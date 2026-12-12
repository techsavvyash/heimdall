package main

import (
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVersionIsStandalone(t *testing.T) {
	t.Setenv("HEIMDALL_MIGRATION_DATABASE_URL", "")
	if code, message := captureRun(t, []string{"--version"}); code != 0 || message != "" {
		t.Fatal("version requires no environment")
	}
	if code, _ := captureRun(t, []string{"--version", "--initialize-session-schema"}); code != 2 {
		t.Fatal("combined version and migration")
	}
}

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
			status, result := captureRun(t, tc.flags)
			if status != tc.status || !strings.Contains(result, tc.output) {
				t.Fatalf("status %d, stderr %q", status, result)
			}
		})
	}
}

func TestManagedExtensionArguments(t *testing.T) {
	t.Setenv("HEIMDALL_MIGRATION_DATABASE_URL", "postgres://127.0.0.1:1/test?sslmode=disable")
	source := filepath.Join(t.TempDir(), "0001.sql")
	if err := os.WriteFile(source, []byte("SELECT 1;"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, family := range []string{"rolepolicy", "resources"} {
		install := "--initialize-" + family + "-schema"
		for _, tc := range []struct {
			name   string
			flags  []string
			code   int
			output string
		}{
			{"requires drainage", []string{install, "--sql", source}, 2, "required inputs"},
			{"requires SQL", []string{install, "--writers-drained"}, 2, "required inputs"},
			{"requires pinned bytes", []string{install, "--writers-drained", "--sql", source}, 1, "invalid_argument"},
			{"refuses competing modes", []string{install, "--writers-drained", "--sql", source, "--status", family}, 2, "required inputs"},
			{"status accepts no SQL", []string{"--status", family, "--sql", source}, 2, "required inputs"},
			{"status accepts no drainage assertion", []string{"--status", family, "--writers-drained"}, 2, "required inputs"},
			{"status accepts the family", []string{"--status", family}, 1, "unavailable"},
		} {
			t.Run(family+"/"+tc.name, func(t *testing.T) {
				code, result := captureRun(t, tc.flags)
				if code != tc.code || !strings.Contains(result, tc.output) {
					t.Fatalf("status %d, stderr %q", code, result)
				}
			})
		}
	}
}

func captureRun(t *testing.T, args []string) (int, string) {
	t.Helper()
	flagSet, originalArgs, stderr := flag.CommandLine, os.Args, os.Stderr
	t.Cleanup(func() { flag.CommandLine, os.Args, os.Stderr = flagSet, originalArgs, stderr })
	capture, err := os.CreateTemp(t.TempDir(), "stderr")
	if err != nil {
		t.Fatal(err)
	}
	defer capture.Close()
	os.Stderr = capture
	os.Args = append([]string{"heimdall-migrate"}, args...)
	flag.CommandLine = flag.NewFlagSet(os.Args[0], flag.ContinueOnError)
	status := run()
	contents, err := os.ReadFile(capture.Name())
	if err != nil {
		t.Fatal(err)
	}
	return status, string(contents)
}
