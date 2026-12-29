package main

import (
	"encoding/json"
	"reflect"
	"strings"

	ma "github.com/bytebase/omni/mariadb/ast"
	maria "github.com/bytebase/omni/mariadb/parser"
	mariaLimit "github.com/bytebase/omni/mariadb/resultlimit"
	my "github.com/bytebase/omni/mysql/ast"
	mysql "github.com/bytebase/omni/mysql/parser"
	mysqlLimit "github.com/bytebase/omni/mysql/resultlimit"
)

const maxSQL = 100 * 1024
const maxReply = 512 * 1024

// A SELECT can be rewritten immediately or capped at binding time.
type rowLimit struct {
	SQL       string `json:"sql,omitempty"`
	Parameter *int   `json:"parameter,omitempty"`
}

// The function restrictions and the decision about an executing plan
// live in DBHub's TypeScript policy.
type facts struct {
	tooDeep bool
	Form    string    `json:"form"`
	Target  string    `json:"target"`
	Analyze bool      `json:"analyze"`
	Into    bool      `json:"into"`
	Calls   []string  `json:"calls"`
	Limit   *rowLimit `json:"limit,omitempty"`
}

// Reviewed nodes below a read or a plan. The artifact tests snapshot every
// field of these types in both dialects. Unrecognized children fail closed.
const readNodes = `
 SelectStmt ShowStmt ExplainStmt InsertStmt UpdateStmt DeleteStmt
 CommonTableExpr BinaryExpr UnaryExpr FuncCallExpr JSONValueOptions JSONValueResponse
 SubqueryExpr CaseExpr CaseWhen BetweenExpr InExpr LikeExpr IsExpr ExistsExpr
 CastExpr ExtractExpr PositionExpr ColumnRef TableRef IndexHint IntLit FloatLit
 StringLit BoolLit NullLit HexLit BitLit TemporalLit Assignment OrderByItem
 Limit JoinClause OnCondition UsingCondition ResTarget WindowDef WindowFrame
 WindowFrameBound IntoClause ForUpdate VariableRef UserSpec ParenExpr StarExpr
 ParamMarkerExpr IntervalExpr KeywordArg WeightStringExpr CollateExpr MatchExpr
 ConvertExpr DefaultExpr RowExpr MemberOfExpr JsonTableExpr JsonTableColumn
 SystemTime ForPortionOf PreviousValueForExpr NextValueForExpr DataType
`

var reviewed = func() map[string]bool {
	m := map[string]bool{}
	for _, name := range strings.Fields(readNodes) {
		m[name] = true
	}
	return m
}()

// A set operation has its own SelectStmt, and so do parentheses around a
// query. Check the primary the statement starts with, which must be a SELECT:
// TABLE and VALUES are refused inside parentheses too. INTO, calls and
// unreviewed nodes are found by collect, which walks the parentheses as well.
func form(node any) string {
	switch s := node.(type) {
	case *my.SelectStmt:
		for s.Left != nil || s.ParenSource != nil {
			if s.Left != nil {
				s = s.Left
			} else {
				s = s.ParenSource
			}
		}
		if s.TableSource != nil || s.ValuesSource != nil {
			return "unknown"
		}
		return "select"
	case *ma.SelectStmt:
		for s.Left != nil || s.ParenSource != nil {
			if s.Left != nil {
				s = s.Left
			} else {
				s = s.ParenSource
			}
		}
		if s.ValuesSource != nil {
			return "unknown"
		}
		return "select"
	case *my.ShowStmt, *ma.ShowStmt:
		return "show"
	case *my.ExplainStmt, *ma.ExplainStmt:
		return "plan"
	case *my.InsertStmt, *ma.InsertStmt:
		return "insert"
	case *my.UpdateStmt, *ma.UpdateStmt:
		return "update"
	case *my.DeleteStmt, *ma.DeleteStmt:
		return "delete"
	case *my.GrantStmt, *ma.GrantStmt, *my.GrantRoleStmt, *ma.GrantRoleStmt:
		return "grant"
	case *my.RevokeStmt, *ma.RevokeStmt, *my.RevokeRoleStmt, *ma.RevokeRoleStmt:
		return "revoke"
	case nil:
		return "unknown"
	}
	name := reflect.TypeOf(node).Elem().Name()
	for _, verb := range []string{"Create", "Alter", "Drop", "Truncate", "Rename"} {
		if strings.HasPrefix(name, verb) && strings.HasSuffix(name, "Stmt") {
			return strings.ToLower(verb)
		}
	}
	return "unknown"
}

// Use Inspect to enumerate only immediate children. A long left-deep sum
// or WHERE chain must not consume the host stack.
func collect[N any](root N, inspect func(N, func(N) bool)) facts {
	f := facts{Form: form(root), Calls: []string{}}
	switch plan := any(root).(type) {
	case *my.ExplainStmt:
		f.Analyze, f.Target = plan.Analyze, form(plan.Stmt)
	case *ma.ExplainStmt:
		f.Analyze, f.Target = plan.Analyze, form(plan.Stmt)
	}
	if f.Form != "select" && f.Form != "show" && f.Form != "plan" {
		return f
	}
	type entry struct {
		node  N
		depth int
	}
	stack := []entry{{root, 1}}
	var depth int
	var first bool
	child := func(n N) bool {
		if first {
			first = false
			return true
		}
		stack = append(stack, entry{n, depth + 1})
		return false
	}
	for len(stack) > 0 {
		last := len(stack) - 1
		n := stack[last].node
		depth = stack[last].depth
		if depth > limit {
			f.tooDeep = true
		}
		stack = stack[:last]
		if !reviewed[reflect.TypeOf(n).Elem().Name()] {
			f.Form = "unknown"
			return f
		}
		switch v := any(n).(type) {
		case *my.SelectStmt:
			f.Into = f.Into || v.Into != nil
		case *ma.SelectStmt:
			f.Into = f.Into || v.Into != nil
		case *my.FuncCallExpr:
			f.Calls = append(f.Calls, strings.ToLower(v.Name))
		case *ma.FuncCallExpr:
			f.Calls = append(f.Calls, strings.ToLower(v.Name))
		case *my.InsertStmt, *ma.InsertStmt, *my.DeleteStmt, *ma.DeleteStmt, *my.UpdateStmt, *ma.UpdateStmt:
			if f.Form != "plan" {
				f.Form = "unknown"
				return f
			}
		}
		first = true
		inspect(n, child)
	}
	return f
}

func analyze(dialect, sql string) string {
	return inspect(dialect, sql, 0, 0)
}

// A positive cap requests a rewrite using the same bounded parser.
func inspect(dialect, sql string, mode, cap int) string {
	if len(sql) > maxSQL {
		return "parseError"
	}
	var f facts
	switch dialect {
	case "mysql":
		list, err := mysql.ParseWithOptions(sql, mysql.ParseOptions{Lex: mysqlMode(mode), MaxNestingDepth: limit})
		if err != nil || list == nil || len(list.Items) != 1 {
			return "parseError"
		}
		f = collect(list.Items[0], my.Inspect)
		if cap > 0 {
			stmt, _ := list.Items[0].(*my.SelectStmt)
			f.Limit = rewrite(sql, f, stmt, cap, mysqlLimit.RewriteSelect)
		}
	case "mariadb":
		list, err := maria.ParseWithOptions(sql, maria.ParseOptions{Lex: mariaMode(mode), MaxNestingDepth: limit})
		if err != nil || list == nil || len(list.Items) != 1 {
			return "parseError"
		}
		f = collect(list.Items[0], ma.Inspect)
		if cap > 0 {
			stmt, _ := list.Items[0].(*ma.SelectStmt)
			f.Limit = rewrite(sql, f, stmt, cap, mariaLimit.RewriteSelect)
		}
	default:
		return "parseError"
	}
	data, err := json.Marshal(f)
	// Escaping SQL for JSON can expand a long string beyond the bridge
	// budget. Keep the policy facts and cap rows locally in that case.
	if len(data) > maxReply && f.Limit != nil {
		f.Limit = nil
		data, err = json.Marshal(f)
	}
	if err != nil || len(data) > maxReply {
		return "analysisError"
	}
	return string(data)
}

// The full walk catches INTO on the last operand of a UNION too.
// RewriteSelect walks recursively, so leave deep trees for local capping.
func rewrite[T any](sql string, f facts, stmt *T, cap int, apply func(string, *T, int) (string, error)) *rowLimit {
	if f.Into || f.Form == "unknown" {
		return nil
	}
	if stmt == nil {
		return nil
	}
	if f.Form != "select" || f.tooDeep {
		return nil
	}
	// A marker has no value until the driver binds it. Ask the host to
	// cap only the outer count, leaving offsets and nested queries alone.
	var count any
	switch s := any(stmt).(type) {
	case *my.SelectStmt:
		if s.Limit != nil {
			count = s.Limit.Count
		}
	case *ma.SelectStmt:
		if s.Limit != nil && !s.Limit.Fetch {
			count = s.Limit.Count
		}
	}
	switch c := count.(type) {
	case *my.ParamMarkerExpr:
		return boundLimit(sql, c.Loc.Start)
	case *ma.ParamMarkerExpr:
		return boundLimit(sql, c.Loc.Start)
	}
	out, err := apply(sql, stmt, cap)
	if err != nil || len(out) > maxReply {
		return nil
	}
	return &rowLimit{SQL: out}
}

func boundLimit(sql string, start int) *rowLimit {
	if start < 0 || start >= len(sql) || sql[start] != '?' {
		return nil
	}
	offset := utf16Offsets(sql)(start)
	return &rowLimit{Parameter: &offset}
}
