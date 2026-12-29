package main

// The WASM stack is smaller than a native Go stack. Pass this ceiling to
// every parser entry point, including the one used for row limits.
const limit = 128
