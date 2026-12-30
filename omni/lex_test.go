package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestLex(t *testing.T) {
	for _, dialect := range []string{"mysql", "mariadb"} {
		for _, tc := range []struct {
			sql  string
			mode int
			want string
		}{
			{"SELECT '😀?', ? /* ? */", 0, `{"first":"select","complete":true,"spans":[[7,12,1],[14,15,3],[16,23,0]]}`},
			{"SELECT /*!50000 ? */ ?", 0, `{"first":"select","complete":true,"spans":[[7,20,2],[21,22,3]]}`},
			{`SELECT 'a\', ?`, 0, `{"first":"select","complete":false,"spans":[[7,14,1]]}`},
			{`SELECT 'a\', ?`, 1, `{"first":"select","complete":true,"spans":[[7,11,1],[13,14,3]]}`},
			{`SELECT "a\", ?`, 2, `{"first":"select","complete":true,"spans":[[7,11,1],[13,14,3]]}`},
			{"SELECT /* open", 0, `{"first":"select","complete":false,"spans":[[7,14,0]]}`},
			{strings.Repeat("?", maxSplit+1), 0, "tooLarge"},
			{strings.Repeat("?,", 50000), 0, "tooLarge"},
		} {
			if got := lex(dialect, tc.sql, tc.mode); got != tc.want {
				t.Errorf("%s, mode %d: got %.150s, want %s", dialect, tc.mode, got, tc.want)
			}
		}
	}
}

func TestRewrite(t *testing.T) {
	limitFor := func(d, sql string) *rowLimit {
		reply := inspect(d, sql, 0, 2)
		if reply == "parseError" {
			return nil
		}
		var f facts
		if err := json.Unmarshal([]byte(reply), &f); err != nil {
			t.Fatal(err)
		}
		return f.Limit
	}
	for _, d := range []string{"mysql", "mariadb"} {
		for _, sql := range []string{
			"SELECT 1 UNION SELECT 2 INTO @n",
			"SELECT " + strings.Repeat("1+", 10000) + "1",
			"SELECT " + strings.Repeat("(", limit) + "1" + strings.Repeat(")", limit),
		} {
			if got := limitFor(d, sql); got != nil {
				t.Errorf("%s: unsafe rewrite %+v", d, got)
			}
		}
		for sql, want := range map[string]int{
			"SELECT '😀' LIMIT ?":                         18,
			"SELECT 1 LIMIT ?, ?":                        18,
			"SELECT 1 LIMIT ? OFFSET ?":                  15,
			"SELECT * FROM (SELECT 1 LIMIT ?) t LIMIT ?": 41,
		} {
			got := limitFor(d, sql)
			if got == nil || got.Parameter == nil || *got.Parameter != want {
				t.Errorf("%s: %s gave %+v, want offset %d", d, sql, got, want)
			}
		}
		if got := limitFor(d, "SELECT 1 FOR UPDATE"); got == nil || got.SQL != "SELECT 1 LIMIT 2 FOR UPDATE" {
			t.Errorf("%s: %+v", d, got)
		}
	}
}
