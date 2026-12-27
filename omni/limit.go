package main

import _ "unsafe"

//go:linkname mysqlLimit github.com/bytebase/omni/mysql/parser.maxNestingDepth
var mysqlLimit int

//go:linkname mariaLimit github.com/bytebase/omni/mariadb/parser.maxNestingDepth
var mariaLimit int

const limit = 128

func configure() bool {
	if mysqlLimit != 10000 || mariaLimit != 10000 {
		return false
	}
	mysqlLimit, mariaLimit = limit, limit
	return true
}
