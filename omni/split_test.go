package main

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"
)

// The pieces a caller gets by slicing the text as JavaScript would.
func pieces(t *testing.T, dialect, sql string) []string {
	t.Helper()
	var numbers []int
	if err := json.Unmarshal([]byte(split(dialect, sql)), &numbers); err != nil || len(numbers)%3 != 0 {
		t.Fatalf("%s %q: %q", dialect, sql, split(dialect, sql))
	}
	units := utf16.Encode([]rune(sql))
	var out []string
	for i := 0; i < len(numbers); i += 3 {
		text := string(utf16.Decode(units[numbers[i]:numbers[i+1]]))
		if numbers[i+2] == 1 {
			text = "empty:" + text
		}
		out = append(out, text)
	}
	return out
}

func TestSplit(t *testing.T) {
	cases := map[string][]string{
		"":                             nil,
		"SELECT 1":                     {"SELECT 1"},
		"SELECT 1;":                    {"SELECT 1"},
		"  SELECT 1 ;  \n":             {"  SELECT 1 ", "empty:  \n"},
		"SELECT 1; -- note":            {"SELECT 1", "empty: -- note"},
		"SELECT 1;; SELECT 2":          {"SELECT 1", "empty:", " SELECT 2"},
		"SELECT 'a;b', `c;d` # e;f\n;": {"SELECT 'a;b', `c;d` # e;f\n"},
		// Offsets are UTF-16: é is one unit, 😀 is two, and both are more bytes.
		"SELECT 'é;😀'; SELECT '😀' -- é\n; SELECT 3": {"SELECT 'é;😀'", " SELECT '😀' -- é\n", " SELECT 3"},
		// A body is one statement, and an executable comment is not empty.
		"CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END; SELECT 3":             {"CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END", " SELECT 3"},
		"CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW BEGIN DELETE FROM b; END": {"CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW BEGIN DELETE FROM b; END"},
		"SELECT 1; /*!50000 SELECT 2 */":                                           {"SELECT 1", " /*!50000 SELECT 2 */"},
		// Left open, so the server reports it.
		"SELECT 1; /* open":  {"SELECT 1", " /* open"},
		"SELECT 1; SELECT '": {"SELECT 1", " SELECT '"},
	}
	for _, d := range []string{"mysql", "mariadb"} {
		for sql, want := range cases {
			got := pieces(t, d, sql)
			if strings.Join(got, "\x00") != strings.Join(want, "\x00") {
				t.Errorf("%s %q: got %q, want %q", d, sql, got, want)
			}
		}
		if split(d, strings.Repeat(" ", maxSplit+1)) != "tooLarge" {
			t.Errorf("%s split past the size limit", d)
		}
		// As many segments as bytes: the reply would be past its own limit.
		if split(d, strings.Repeat(";", maxSplit)) != "tooLarge" {
			t.Errorf("%s reply past the size limit", d)
		}
	}
	if split("postgres", "SELECT 1") != "analysisError" {
		t.Error("split for an unknown dialect")
	}
}

func FuzzSplit(f *testing.F) {
	for _, sql := range []string{"SELECT 1; SELECT 2", "SELECT 'é;😀';", "CREATE PROCEDURE p() BEGIN SELECT 1; END", "DELIMITER $$\nSELECT 1$$", "/*! ;", "';"} {
		f.Add(sql)
	}
	f.Fuzz(func(t *testing.T, sql string) {
		if len(sql) > maxSplit || !utf8.ValidString(sql) {
			return
		}
		length := len(utf16.Encode([]rune(sql)))
		for _, d := range []string{"mysql", "mariadb"} {
			var numbers []int
			if err := json.Unmarshal([]byte(split(d, sql)), &numbers); err != nil || len(numbers)%3 != 0 {
				t.Fatal("invalid response")
			}
			last := 0
			for i := 0; i < len(numbers); i += 3 {
				if numbers[i] < last || numbers[i+1] < numbers[i] || numbers[i+1] > length {
					t.Fatalf("segments out of order: %v", numbers)
				}
				last = numbers[i+1]
			}
		}
	})
}
