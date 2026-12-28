package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestMain(m *testing.M) {
	if !configure() {
		panic("Omni nesting limit changed")
	}
	os.Exit(m.Run())
}

func TestAnalyze(t *testing.T) {
	for _, d := range []string{"mysql", "mariadb"} {
		for _, n := range []int{125, 126, 0} {
			q := "SELECT " + strings.Repeat("(", n) + "1" + strings.Repeat(")", n)
			if (analyze(d, q) == "parseError") != (n > 125) {
				t.Fatalf("%s nesting %d", d, n)
			}
		}
		for _, q := range []string{"", "SELECT (", "SELECT 1; SELECT 2", "SELECT 1; SELECT ("} {
			if analyze(d, q) != "parseError" {
				t.Errorf("%s accepted %q", d, q)
			}
		}
		var f facts
		q := "WITH c AS (SELECT SUM(?) AS n) SELECT * FROM c UNION SELECT ABS(1)"
		if json.Unmarshal([]byte(analyze(d, q)), &f) != nil || f.Form != "select" || len(f.Calls) != 2 {
			t.Fatalf("%s: %+v", d, f)
		}
	}
}

// A query that opens with a parenthesis is read by what is inside it.
func TestAnalyzeParentheses(t *testing.T) {
	type want struct {
		form  string
		into  bool
		calls string
	}
	cases := map[string]want{
		"(SELECT 1)":                                     {"select", false, ""},
		"(((SELECT 1)))":                                 {"select", false, ""},
		"(SELECT 1) UNION (SELECT 2) ORDER BY 1":         {"select", false, ""},
		"((SELECT 1) UNION (SELECT 2)) LIMIT 1":          {"select", false, ""},
		"(WITH c AS (SELECT 1) SELECT * FROM c)":         {"select", false, ""},
		"WITH c AS (SELECT 1) (SELECT * FROM c)":         {"select", false, ""},
		"(SELECT 1 INTO @a)":                             {"select", true, ""},
		"(SELECT 1) INTO @a":                             {"", false, ""},
		"(SELECT 1) UNION (SELECT 2) INTO OUTFILE '/x'":  {"", false, ""},
		"(SELECT f(1)) UNION (SELECT G(2)) ORDER BY h()": {"select", false, "f g h"},
		"(VALUES ROW(1))":                                {"", false, ""},
		"((TABLE t))":                                    {"", false, ""},
		"(TABLE t) UNION (SELECT 1)":                     {"", false, ""},
		"(SELECT 1) UNION (TABLE t)":                     {"", false, ""},
		"(SELECT 1) UNION (VALUES ROW(1))":               {"", false, ""},
		"(DELETE FROM t)":                                {"", false, ""},
		"(SELECT 1) DELETE FROM t":                       {"", false, ""},
		"(SHOW TABLES)":                                  {"", false, ""},
	}
	for _, d := range []string{"mysql", "mariadb"} {
		for q, w := range cases {
			var f facts
			if out := analyze(d, q); out != "parseError" {
				if err := json.Unmarshal([]byte(out), &f); err != nil {
					t.Fatal(err)
				}
			}
			if w.form == "" {
				// Refused: the parser rejects it, or its INTO does.
				if f.Form == "select" && !f.Into {
					t.Errorf("%s accepted %q", d, q)
				}
				continue
			}
			sort.Strings(f.Calls)
			if f.Form != w.form || f.Into != w.into || strings.Join(f.Calls, " ") != w.calls {
				t.Errorf("%s %q: %+v", d, q, f)
			}
		}
	}
}

func FuzzAnalyze(f *testing.F) {
	for _, sql := range []string{"SELECT 1", "SELECT ?", "SELECT (", "SELECT 1; SELECT 2", "WITH c AS (SELECT 1) SELECT * FROM c", "EXPLAIN DELETE FROM t", "ANALYZE SELECT 1", "((SELECT 1) UNION (SELECT 2)) LIMIT 1"} {
		f.Add(sql)
	}
	f.Fuzz(func(t *testing.T, sql string) {
		if len(sql) > maxSQL || !utf8.ValidString(sql) {
			return
		}
		for _, d := range []string{"mysql", "mariadb"} {
			if out := analyze(d, sql); out != "parseError" && !json.Valid([]byte(out)) {
				t.Fatal("invalid response")
			}
		}
	})
}

func moduleDir(t *testing.T) string {
	out, err := exec.Command("go", "list", "-m", "-f", "{{.Dir}}", "github.com/bytebase/omni").Output()
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(out))
}

// Record fields including embedded and scalar fields, plus every use of the
// private nesting state. Review the diff before refreshing this file.
func TestManifest(t *testing.T) {
	var manifest []string
	files := token.NewFileSet()
	for _, dialect := range []string{"mysql", "mariadb"} {
		for _, pkg := range []string{"ast", "parser"} {
			paths, err := filepath.Glob(filepath.Join(moduleDir(t), dialect, pkg, "*.go"))
			if err != nil || len(paths) == 0 {
				t.Fatal("missing Omni sources")
			}
			for _, path := range paths {
				if strings.HasSuffix(path, "_test.go") {
					continue
				}
				src, err := parser.ParseFile(files, path, nil, 0)
				if err != nil {
					t.Fatal(err)
				}
				for _, decl := range src.Decls {
					scope := "package"
					if fn, ok := decl.(*ast.FuncDecl); ok {
						scope = fn.Name.Name
					}
					ast.Inspect(decl, func(n ast.Node) bool {
						switch v := n.(type) {
						case *ast.TypeSpec:
							if pkg == "ast" && reviewed[v.Name.Name] {
								var buf bytes.Buffer
								if err := format.Node(&buf, files, v.Type); err != nil {
									t.Fatal(err)
								}
								manifest = append(manifest, dialect+"."+v.Name.Name+" "+strings.Join(strings.Fields(buf.String()), " "))
							}
						case *ast.ValueSpec:
							if pkg == "parser" && v.Names[0].Name == "maxNestingDepth" {
								var buf bytes.Buffer
								if err := format.Node(&buf, files, v); err != nil {
									t.Fatal(err)
								}
								manifest = append(manifest, dialect+" "+buf.String())
							}
						case *ast.Ident:
							if pkg == "parser" {
								switch v.Name {
								case "depth", "maxNestingDepth", "enterNesting", "leaveNesting":
									manifest = append(manifest, fmt.Sprintf("%s/%s %s %s", dialect, filepath.Base(path), scope, v.Name))
								}
							}
						}
						return true
					})
				}
			}
		}
	}
	sort.Strings(manifest)
	actual := []byte(strings.Join(manifest, "\n") + "\n")
	const path = "manifest.txt"
	if os.Getenv("UPDATE_MANIFEST") == "1" {
		if err := os.WriteFile(path, actual, 0644); err != nil {
			t.Fatal(err)
		}
	}
	expected, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(expected, actual) {
		t.Fatal("Omni AST or nesting checks changed. Review UPDATE_MANIFEST=1 go test -run TestManifest and the source diff.")
	}
}

func TestCorpus(t *testing.T) {
	for _, dialect := range []string{"mysql", "mariadb"} {
		file, err := os.Open(filepath.Join(moduleDir(t), dialect, "parser", "testdata", "compat.tsv"))
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		lines := bufio.NewScanner(file)
		lines.Buffer(nil, 1024*1024)
		counts := map[string]int{}
		for lines.Scan() {
			fields := strings.SplitN(lines.Text(), "\t", 5)
			if len(fields) != 5 || fields[1] != "accept" || !utf8.ValidString(fields[4]) {
				continue
			}
			result := analyze(dialect, fields[4])
			if result == "parseError" {
				counts[result]++
				continue
			}
			var f facts
			if err := json.Unmarshal([]byte(result), &f); err != nil {
				t.Fatal(err)
			}
			counts[f.Form]++
		}
		if err := lines.Err(); err != nil {
			t.Fatal(err)
		}
		if counts["select"] == 0 {
			t.Fatal("empty query corpus")
		}
		t.Log(dialect, counts)
	}
}
