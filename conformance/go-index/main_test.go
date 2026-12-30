package main

import (
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"
)

func TestPortableVectors(t *testing.T) {
	for _, name := range []string{"article-hash", "metadata-header", "d-tag", "wire-fixtures"} {
		data, err := os.ReadFile("../v1/" + name + ".json")
		if err != nil {
			t.Fatal(err)
		}
		var suite struct {
			Operation string
			Cases     []struct {
				ID       string
				Args     []json.RawMessage
				Expected any
			}
		}
		if json.Unmarshal(data, &suite) != nil || len(suite.Cases) == 0 {
			t.Fatalf("bad vectors: %s", name)
		}
		for _, c := range suite.Cases {
			t.Run(c.ID, func(t *testing.T) {
				var got any
				if suite.Operation == "verifyEvent" {
					_, got = verify(c.Args[0])
				} else {
					var s string
					if err := json.Unmarshal(c.Args[0], &s); err != nil {
						t.Fatal(err)
					}
					switch suite.Operation {
					case "articleDTag":
						got = sha(s)[:16]
					case "canonicalArticleHash":
						got = articleHash(s)
					case "stripMetadataHeader":
						got = header.ReplaceAllString(s, "")
					default:
						t.Fatal("unrecognized operation")
					}
				}
				if got != c.Expected {
					t.Errorf("got %v, want %v", got, c.Expected)
				}
			})
		}
	}
}

func TestBoundedInput(t *testing.T) {
	for _, s := range []string{`null`, `{"events":null}`, `{"events":[]}{}`, strings.Repeat(" ", 8<<20) + `{"events":[]}`, `{"events":[` + strings.Repeat("0,", 256) + `0]}`} {
		if run(strings.NewReader(s), io.Discard, 0, "") == nil {
			t.Errorf("accepted invalid bundle of length %d", len(s))
		}
	}
}
