package main

import "syscall/js"

func main() {
	if !configure() {
		return
	}
	js.Global().Set("inspectSQL", js.FuncOf(func(_ js.Value, args []js.Value) (result any) {
		defer func() {
			if recover() != nil {
				result = "analysisError"
			}
		}()
		return analyze(args[0].String(), args[1].String())
	}))
	js.Global().Set("splitSQL", js.FuncOf(func(_ js.Value, args []js.Value) (result any) {
		defer func() {
			if recover() != nil {
				result = "analysisError"
			}
		}()
		return split(args[0].String(), args[1].String())
	}))
	select {}
}
