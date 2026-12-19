package main

import (
	"encoding/base64"
	"testing"
)

func TestDecodeLaunchConfig(t *testing.T) {
	encoded := base64.RawURLEncoding.EncodeToString([]byte(
		`{"schemaVersion":1,"executable":"C:\\Tools\\agent.exe","args":["a b","quote\"value"],"parentPid":42}`,
	))
	config, err := decodeLaunchConfig(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if config.Executable != `C:\Tools\agent.exe` || config.ParentPID != 42 {
		t.Fatalf("unexpected config: %#v", config)
	}
}

func TestDecodeLaunchConfigRejectsTrailingJSONValue(t *testing.T) {
	encoded := base64.RawURLEncoding.EncodeToString([]byte(
		`{"schemaVersion":1,"executable":"agent.exe","args":[],"parentPid":42} {}`,
	))
	if _, err := decodeLaunchConfig(encoded); err == nil {
		t.Fatal("expected trailing JSON value to fail")
	}
}

func TestQuoteWindowsArgument(t *testing.T) {
	tests := map[string]string{
		"":              `""`,
		"plain":         `plain`,
		"/d":            `/d`,
		"/s":            `/s`,
		"/c":            `/c`,
		`..\setup-0.cmd`: `..\setup-0.cmd`,
		"two words":     `"two words"`,
		"tab\tvalue":    "\"tab\tvalue\"",
		`C:\dir\`:       `C:\dir\`,
		`C:\dir with\`:  `"C:\dir with\\"`,
		`say "hello"`:   `"say \"hello\""`,
		`a\"b`:          `"a\\\"b"`,
	}
	for input, expected := range tests {
		if actual := quoteWindowsArgument(input); actual != expected {
			t.Errorf("quoteWindowsArgument(%q) = %q, want %q", input, actual, expected)
		}
	}
}

func TestBuildWindowsCommandLine(t *testing.T) {
	actual := buildWindowsCommandLine(`C:\Program Files\agent.exe`, []string{"", `tail\`, `a b\`})
	expected := `"C:\Program Files\agent.exe" "" tail\ "a b\\"`
	if actual != expected {
		t.Fatalf("command line = %q, want %q", actual, expected)
	}
	cmdLine := buildWindowsCommandLine(`C:\Windows\System32\cmd.exe`, []string{"/d", "/s", "/c", "echo ready > base.txt"})
	wantCmd := `C:\Windows\System32\cmd.exe /d /s /c "echo ready > base.txt"`
	if cmdLine != wantCmd {
		t.Fatalf("cmd.exe command line = %q, want %q", cmdLine, wantCmd)
	}
}

// Independent Win32 CommandLineToArgvW parser used as a round-trip test oracle.
func parseWindowsCommandLine(cmd string) []string {
	var args []string
	i := 0
	for i < len(cmd) {
		for i < len(cmd) && (cmd[i] == ' ' || cmd[i] == '\t') {
			i++
		}
		if i >= len(cmd) {
			break
		}
		var arg []byte
		inQuotes := false
		for i < len(cmd) {
			if !inQuotes && (cmd[i] == ' ' || cmd[i] == '\t') {
				break
			}
			if len(args) == 0 {
				if cmd[i] == '"' {
					inQuotes = !inQuotes
					i++
					continue
				}
				arg = append(arg, cmd[i])
				i++
				continue
			}
			if cmd[i] == '\\' {
				slashes := 0
				for i < len(cmd) && cmd[i] == '\\' {
					slashes++
					i++
				}
				if i < len(cmd) && cmd[i] == '"' {
					for k := 0; k < slashes/2; k++ {
						arg = append(arg, '\\')
					}
					if slashes%2 == 1 {
						arg = append(arg, '"')
					} else {
						inQuotes = !inQuotes
					}
					i++
				} else {
					for k := 0; k < slashes; k++ {
						arg = append(arg, '\\')
					}
				}
				continue
			}
			if cmd[i] == '"' {
				if inQuotes && i+1 < len(cmd) && cmd[i+1] == '"' {
					arg = append(arg, '"')
					i += 2
				} else {
					inQuotes = !inQuotes
					i++
				}
				continue
			}
			arg = append(arg, cmd[i])
			i++
		}
		args = append(args, string(arg))
	}
	return args
}

func TestBuildWindowsCommandLineRoundTripsArgv(t *testing.T) {
	cases := []struct {
		exe  string
		args []string
	}{
		{`C:\Windows\System32\cmd.exe`, []string{"/d", "/v:off", "/c", `..\setup-0.cmd`}},
		{`C:\Program Files\nodejs\node.exe`, []string{"", "plain", `tail\`, "two words", `a b\`, `say "hello"`, `a\"b`, `\\server\share\`, "line1\nline2", "tab\tsep", "a&b>c|d(e)^f%g%", "emoji😀"}},
	}
	for _, tc := range cases {
		line := buildWindowsCommandLine(tc.exe, tc.args)
		got := parseWindowsCommandLine(line)
		want := append([]string{tc.exe}, tc.args...)
		if len(got) != len(want) {
			t.Fatalf("round-trip len(%q) = %d (%#v), want %d (%#v)", line, len(got), got, len(want), want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("round-trip arg[%d] of %q = %q, want %q", i, line, got[i], want[i])
			}
		}
	}
}
