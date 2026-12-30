// Command go-index reads one bounded X-Ray bundle from stdin. It never
// opens a socket. Only verified signed fields cross the output boundary.
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"unicode/utf8"
)

type record struct {
	Tier    int    `json:"tier"`
	Shape   string `json:"shape"`
	Address string `json:"address"`
	Event   event  `json:"event"`
}

type result struct {
	Rejected int      `json:"rejected"`
	Records  []record `json:"records"`
}

type tagKey struct{ name, value string }

func index(input []json.RawMessage, tier int, filter *tagKey) result {
	out := result{Records: []record{}}
	latest := make(map[string]event)
	for _, raw := range input {
		e, ok := verify(raw)
		if !ok {
			out.Rejected++
			continue
		}
		// Never let an unverified event, even a duplicate id, choose a winner.
		address := e.ID
		if e.Kind >= 30000 && e.Kind < 40000 {
			ds := 0
			for _, t := range e.Tags {
				if t[0] == "d" {
					ds++
				}
			}
			if ds != 1 || e.first("d") == "" {
				continue
			}
			address = fmt.Sprintf("%d:%s:%s", e.Kind, e.Pubkey, e.first("d"))
		}
		prev, exists := latest[address]
		if !exists || e.Created > prev.Created || (e.Created == prev.Created && e.ID < prev.ID) {
			latest[address] = e
		}
	}

	// Choose the latest address *before* applying a tag or profile filter.
	// A superseded record must never reappear when its replacement changes tags.
	byTag := make(map[tagKey]map[string]bool)
	if filter != nil {
		for address, e := range latest {
			for _, tag := range e.Tags {
				if len(tag) < 2 || len(tag[0]) != 1 {
					continue
				}
				key := tagKey{tag[0], tag[1]}
				if byTag[key] == nil {
					byTag[key] = make(map[string]bool)
				}
				byTag[key][address] = true
			}
		}
	}
	for address, e := range latest {
		if filter != nil && !byTag[*filter][address] {
			continue
		}
		n, shape := e.classify()
		if n != 0 && (tier == 0 || n == tier) {
			out.Records = append(out.Records, record{n, shape, address, e})
		}
	}
	sort.Slice(out.Records, func(i, j int) bool { return out.Records[i].Event.ID < out.Records[j].Event.ID })
	return out
}

func run(in io.Reader, out io.Writer, tier int, tag string) error {
	if tier < 0 || tier > 3 {
		return errors.New("tier must be 0, 1, 2 or 3")
	}
	var key *tagKey
	if tag != "" {
		name, value, ok := strings.Cut(tag, "=")
		if !ok || len(name) != 1 || !strings.Contains("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ", name) {
			return errors.New("use one exact tag such as -tag i=https://example.com/story")
		}
		key = &tagKey{name, value}
	}
	const limit = 8 << 20
	input, err := io.ReadAll(io.LimitReader(in, limit+1))
	if err != nil {
		return err
	}
	var bundle struct {
		Events []json.RawMessage `json:"events"`
	}
	if len(input) > limit || !utf8.Valid(input) || json.Unmarshal(input, &bundle) != nil ||
		bundle.Events == nil || len(bundle.Events) > 256 {
		return errors.New("expected a UTF-8 JSON bundle of up to 256 events and 8 MiB")
	}
	return json.NewEncoder(out).Encode(index(bundle.Events, tier, key))
}

func main() {
	tier := flag.Int("tier", 0, "one draft (1, 2, 3) or all (0)")
	tag := flag.String("tag", "", "exact single-letter tag, e.g. i=doi:10.1234/paper")
	flag.Parse()
	if flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	if err := run(os.Stdin, os.Stdout, *tier, *tag); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
