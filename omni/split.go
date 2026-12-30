package main

import "strconv"

// Split is a scanner: linear, with no nesting to limit. The cap bounds how
// long one call can hold the server's only thread: about 110 ms for 256 KiB
// of bare delimiters, the slowest input found.
const maxSplit = 256 * 1024

type segment struct {
	start, end int
	empty      bool
}

// split returns where the segments of a batch are, as a JSON array of
// start, end, empty triples. Offsets count UTF-16 code units, which is how
// the caller indexes the text. A segment leaves out the delimiter after it.
func split(dialect, sql string) string { return splitMode(dialect, sql, 0) }

func splitMode(dialect, sql string, mode int) string {
	if len(sql) > maxSplit {
		return "tooLarge"
	}
	var segments []segment
	switch dialect {
	case "mysql":
		for _, s := range mysqlMode(mode).Split(sql) {
			segments = append(segments, segment{s.ByteStart, s.ByteEnd, s.Empty()})
		}
	case "mariadb":
		for _, s := range mariaMode(mode).Split(sql) {
			segments = append(segments, segment{s.ByteStart, s.ByteEnd, s.Empty()})
		}
	default:
		return "analysisError"
	}

	// Segments are in order, so one pass over the text converts every offset.
	unitsAt := utf16Offsets(sql)
	prev := 0
	reply := []byte{'['}
	for i, s := range segments {
		if s.start < prev || s.end < s.start || s.end > len(sql) {
			return "analysisError"
		}
		prev = s.end
		if i > 0 {
			reply = append(reply, ',')
		}
		reply = strconv.AppendInt(reply, int64(unitsAt(s.start)), 10)
		reply = append(reply, ',')
		reply = strconv.AppendInt(reply, int64(unitsAt(s.end)), 10)
		if s.empty {
			reply = append(reply, ",1"...)
		} else {
			reply = append(reply, ",0"...)
		}
		// The closing bracket is still to come, and counts.
		if len(reply)+1 > maxReply {
			return "tooLarge"
		}
	}
	return string(append(reply, ']'))
}
