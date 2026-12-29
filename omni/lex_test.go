package main

import (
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
			{"SELECT '😀?', ? /* ? */", 0, `{"complete":true,"spans":[[7,12,1],[14,15,3],[16,23,0]]}`},
			{"SELECT /*!50000 ? */ ?", 0, `{"complete":true,"spans":[[7,20,2],[21,22,3]]}`},
			{`SELECT 'a\', ?`, 0, `{"complete":false,"spans":[[7,14,1]]}`},
			{`SELECT 'a\', ?`, 1, `{"complete":true,"spans":[[7,11,1],[13,14,3]]}`},
			{`SELECT "a\", ?`, 2, `{"complete":true,"spans":[[7,11,1],[13,14,3]]}`},
			{"SELECT /* open", 0, `{"complete":false,"spans":[[7,14,0]]}`},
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
	for _, d := range []string{"mysql", "mariadb"} {
		for _, sql := range []string{
			"SELECT 1 UNION SELECT 2 INTO @n",
			"SELECT " + strings.Repeat("1+", 10000) + "1",
			"SELECT " + strings.Repeat("(", limit) + "1" + strings.Repeat(")", limit),
		} {
			if got := inspect(d, sql, 0, 2); got != "parseError" {
				t.Errorf("%s: unsafe rewrite %.100s", d, got)
			}
		}
		for _, sql := range []string{"SELECT 1 LIMIT ?", "SELECT 1 LIMIT ?, ?", "SELECT 1 LIMIT ? OFFSET ?"} {
			if got := inspect(d, sql, 0, 2); got != "parameterLimit" {
				t.Errorf("%s: %s gave %s", d, sql, got)
			}
		}
		if got := inspect(d, "SELECT 1 FOR UPDATE", 0, 2); got != "SELECT 1 LIMIT 2 FOR UPDATE" {
			t.Errorf("%s: %s", d, got)
		}
	}
}
