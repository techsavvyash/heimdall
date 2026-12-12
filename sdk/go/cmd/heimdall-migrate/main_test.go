package main

import (
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestManagedGenerationsArguments(t *testing.T) {
	// Parsing and checksum guards need no live database.
	t.Setenv("HEIMDALL_MIGRATION_DATABASE_URL", "postgres://127.0.0.1:1/test?sslmode=disable")
	source := filepath.Join(t.TempDir(), "0004.sql")
	if err := os.WriteFile(source, []byte("SELECT 1;"), 0600); err != nil {
		t.Fatal(err)
	}
	upgrade := "--upgrade-managed-generations"
	for _, tc := range []struct {
		name   string
		flags  []string
		status int
		output string
	}{
		{"requires drainage", []string{upgrade, "--sql", source}, 2, "required inputs"},
		{"requires SQL", []string{upgrade, "--writers-drained"}, 2, "required inputs"},
		{"refuses multiple modes", []string{upgrade, "--writers-drained", "--sql", source, "--status", "managed"}, 2, "required inputs"},
		{"refuses SQL directory", []string{upgrade, "--writers-drained", "--sql", source, "--sql-directory", filepath.Dir(source)}, 2, "required inputs"},
		{"requires pinned bytes", []string{upgrade, "--writers-drained", "--sql", source}, 1, "invalid_argument"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			flagSet, args, stderr := flag.CommandLine, os.Args, os.Stderr
			t.Cleanup(func() { flag.CommandLine, os.Args, os.Stderr = flagSet, args, stderr })
			capture, err := os.CreateTemp(t.TempDir(), "stderr")
			if err != nil {
				t.Fatal(err)
			}
			defer capture.Close()
			os.Stderr = capture
			os.Args = append([]string{"heimdall-migrate"}, tc.flags...)
			flag.CommandLine = flag.NewFlagSet(os.Args[0], flag.ContinueOnError)
			status := run()
			result, err := os.ReadFile(capture.Name())
			if err != nil || status != tc.status || !strings.Contains(string(result), tc.output) {
				t.Fatalf("status %d, stderr %q, error %v", status, result, err)
			}
		})
	}
}
