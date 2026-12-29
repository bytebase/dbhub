package main

import (
	"encoding/json"
	"strings"
	"unicode/utf8"

	maria "github.com/bytebase/omni/mariadb/parser"
	mysql "github.com/bytebase/omni/mysql/parser"
)

// Compare the four possible quoting modes without assuming the state of a
// pooled connection. Version-dependent SQL is kept opaque to rewrites.
func mysqlMode(mode int) mysql.LexOptions {
	return mysql.LexOptions{NoBackslashEscapes: mode&1 != 0, ANSIQuotes: mode&2 != 0}
}

func mariaMode(mode int) maria.LexOptions {
	return maria.LexOptions{NoBackslashEscapes: mode&1 != 0, ANSIQuotes: mode&2 != 0}
}

const (
	commentSpan = iota
	quoteSpan
	executableSpan
	parameterSpan
)

type lexical struct {
	First      string   `json:"first"`
	Definition string   `json:"definition,omitempty"`
	Complete   bool     `json:"complete"`
	Spans      [][3]int `json:"spans"`
}

// lex returns the ranges needed by the host. Between tokens Omni has
// consumed only whitespace and comments. Never interpret a '?' by looking
// inside a string, a comment or a quoted identifier.
func lex(dialect, sql string, mode int) string {
	if len(sql) > maxSplit {
		return "tooLarge"
	}
	result := lexical{Complete: true, Spans: make([][3]int, 0)}
	var next func() (int, int, int)
	var failed func() bool
	switch dialect {
	case "mysql":
		l := mysqlMode(mode).NewLexer(sql)
		next = func() (int, int, int) { t := l.NextToken(); return t.Type, t.Loc, t.End }
		failed = l.Failed
	case "mariadb":
		l := mariaMode(mode).NewLexer(sql)
		next = func() (int, int, int) { t := l.NextToken(); return t.Type, t.Loc, t.End }
		failed = l.Failed
	default:
		return "analysisError"
	}

	// A mysql:// connection can also point at MariaDB. Its lexer recognizes
	// both comment prefixes and excludes markers inside ordinary comments.
	var comments [][2]int
	if strings.Contains(sql, "/*M!") || (dialect == "mariadb" && strings.Contains(sql, "/*!")) {
		cs, err := mariaMode(mode).ExecutableComments(sql)
		result.Complete = err == nil
		for _, c := range cs {
			comments = append(comments, [2]int{c.Start, c.End})
		}
	} else if strings.Contains(sql, "/*!") {
		cs, err := mysqlMode(mode).ExecutableComments(sql)
		result.Complete = err == nil
		for _, c := range cs {
			comments = append(comments, [2]int{c.Start, c.End})
		}
	}
	unitsAt := utf16Offsets(sql)
	add := func(lo, hi, kind int) {
		result.Spans = append(result.Spans, [3]int{unitsAt(lo), unitsAt(hi), kind})
	}
	gap := func(lo, hi int) {
		const space = " \r\t\n\f\v"
		rest := strings.TrimLeft(sql[lo:hi], space)
		start := hi - len(rest)
		raw := strings.TrimRight(rest, space)
		if raw == "" {
			return
		}
		add(start, start+len(raw), commentSpan)
	}
	// The logger also sees incomplete and version-dependent definitions
	// (including mysqldump headers split across executable comments). Track
	// their headers using Omni tokens even when there is no complete AST.
	header, paren := false, false
	pos := 0
	for {
		typ, start, end := next()
		if start < 0 || end < start || end > len(sql) || (typ != 0 && start == end) {
			return "analysisError"
		}
		if typ != 0 {
			raw := sql[start:end]
			word := ""
			if len(raw) <= 16 && (raw[0] >= 'A' && raw[0] <= 'Z' || raw[0] >= 'a' && raw[0] <= 'z') {
				word = strings.ToLower(raw)
			}
			if result.First == "" && raw != "(" {
				result.First = word
				if word == "" {
					result.First = "other"
				}
			}
			// CURRENT_USER() can precede a routine. A nonempty column
			// list ends the header, e.g. CREATE TABLE t (event int).
			if paren && raw != ")" {
				header = false
			}
			paren = raw == "("
			switch word {
			case "create", "alter":
				header = true
			case "procedure", "function", "trigger", "event", "package":
				if header {
					result.Definition = "routine"
				}
			case "view", "proc":
				if header && result.Definition == "" {
					result.Definition = "view"
				}
			}
		}
		for len(comments) > 0 && comments[0][0] <= start {
			c := comments[0]
			comments = comments[1:]
			if c[0] < pos || c[1] > len(sql) || c[1] <= c[0] {
				return "analysisError"
			}
			gap(pos, c[0])
			add(c[0], c[1], executableSpan)
			pos = c[1]
		}
		if start >= pos {
			gap(pos, start)
			if end > start {
				raw := sql[start:end]
				if typ == '?' {
					add(start, end, parameterSpan)
				} else if strings.ContainsAny(raw, "'\x22\x60") {
					add(start, end, quoteSpan)
				}
			}
			pos = end
		}
		if typ == 0 {
			break
		}
	}
	result.Complete = result.Complete && !failed()
	data, err := json.Marshal(result)
	if err != nil {
		return "analysisError"
	}
	if len(data) > maxReply {
		return "tooLarge"
	}
	return string(data)
}

// Both callers supply monotonically increasing byte offsets.
func utf16Offsets(sql string) func(int) int {
	bytes, units := 0, 0
	return func(offset int) int {
		for bytes < offset {
			r, size := utf8.DecodeRuneInString(sql[bytes:])
			bytes += size
			units++
			if r > 0xFFFF {
				units++
			}
		}
		return units
	}
}
