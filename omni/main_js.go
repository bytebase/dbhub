package main

import "syscall/js"

func expose(name string, fn func(string, string, int, int) string) {
	js.Global().Set(name, js.FuncOf(func(_ js.Value, args []js.Value) (result any) {
		defer func() {
			if recover() != nil {
				result = "analysisError"
			}
		}()
		var mode, cap int
		if len(args) > 2 {
			mode = args[2].Int()
		}
		if len(args) > 3 {
			cap = args[3].Int()
		}
		return fn(args[0].String(), args[1].String(), mode, cap)
	}))
}

func main() {
	expose("inspectSQL", inspect)
	expose("splitSQL", func(d, sql string, mode, _ int) string { return splitMode(d, sql, mode) })
	expose("lexSQL", func(d, sql string, mode, _ int) string { return lex(d, sql, mode) })
	select {}
}
