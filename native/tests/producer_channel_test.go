//go:build linux

// Copied beside the exact owned Go endpoint only by disposable CI. Not a service.
package activity

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// fixtureTree owns the mount the copied probe runs from. The system calls are fields so
// the fault-injection tests can fail each one without root or a real mount.
type fixtureTree struct {
	directory, probe string
	probeInfo        os.FileInfo
	mounted          bool
	mount            func(source, target, fstype string, flags uintptr, data string) error
	unmount          func(target string, flags int) error
	readDir          func(name string) ([]os.DirEntry, error)
	write            func(file *os.File, content []byte) (int, error)
}

func newFixtureTree(directory string) *fixtureTree {
	return &fixtureTree{directory: directory, probe: filepath.Join(directory, "probe"),
		mount: syscall.Mount, unmount: syscall.Unmount, readDir: os.ReadDir, write: (*os.File).Write}
}

func (tree *fixtureTree) mountTree() error {
	err := tree.mount("gi-producer-channel-fixture", tree.directory, "tmpfs",
		syscall.MS_NOSUID|syscall.MS_NODEV, "mode=0755,size=32m")
	tree.mounted = err == nil
	return err
}

// copyProbe records the created file's identity before writing to it, so that release
// can also remove a partially written probe.
func (tree *fixtureTree) copyProbe(content []byte) error {
	file, err := os.OpenFile(tree.probe, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0755)
	if err != nil {
		return err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return err
	}
	tree.probeInfo = info
	if _, err := tree.write(file, content); err != nil {
		file.Close()
		return err
	}
	return file.Close()
}

// release returns every failure and stops before removing anything it does not own.
func (tree *fixtureTree) release() []string {
	var failures []string
	if tree.probeInfo != nil {
		current, err := os.Lstat(tree.probe)
		if err != nil || !os.SameFile(tree.probeInfo, current) {
			return append(failures, "probe replaced; cleanup refused")
		}
		if err := os.Remove(tree.probe); err != nil {
			failures = append(failures, "probe cleanup failed")
		}
	}
	if tree.mounted {
		// An unexpected leftover must fail cleanup instead of vanishing with the mount.
		leftovers, err := tree.readDir(tree.directory)
		if err != nil || len(leftovers) != 0 {
			return append(failures, "fixture mount not empty; cleanup refused")
		}
		if err := tree.unmount(tree.directory, 0); err != nil {
			return append(failures, "fixture mount cleanup failed")
		}
	}
	if err := os.Remove(tree.directory); err != nil {
		failures = append(failures, "fixture directory cleanup failed")
	}
	return failures
}

func TestFixtureMountCleanup(t *testing.T) {
	injected := errors.New("injected fault")
	content := []byte("synthetic probe")
	for _, test := range []struct {
		name                  string
		mountErr, copyErr     error
		listErr, unmountErr   error
		leftover, replaceFile bool
		want                  string // the single expected cleanup failure; empty means clean
		unmounts              int
		remains               bool
	}{
		{name: "clean", unmounts: 1},
		{name: "failed mount", mountErr: injected},
		{name: "failed probe write", copyErr: injected, unmounts: 1},
		{name: "failed leftover listing", listErr: injected, remains: true, want: "fixture mount not empty; cleanup refused"},
		{name: "unexpected leftover", leftover: true, remains: true, want: "fixture mount not empty; cleanup refused"},
		{name: "replaced probe", replaceFile: true, remains: true, want: "probe replaced; cleanup refused"},
		{name: "busy unmount", unmountErr: syscall.EBUSY, unmounts: 1, remains: true, want: "fixture mount cleanup failed"},
	} {
		t.Run(test.name, func(t *testing.T) {
			directory := filepath.Join(t.TempDir(), "tree")
			if err := os.Mkdir(directory, 0755); err != nil {
				t.Fatal(err)
			}
			unmounts := 0
			tree := newFixtureTree(directory)
			tree.mount = func(string, string, string, uintptr, string) error { return test.mountErr }
			tree.unmount = func(target string, flags int) error {
				if target != directory || flags != 0 {
					t.Errorf("unexpected unmount: %s %d", target, flags)
				}
				unmounts++
				return test.unmountErr
			}
			if test.listErr != nil {
				tree.readDir = func(string) ([]os.DirEntry, error) { return nil, test.listErr }
			}
			if test.copyErr != nil {
				// Leave a partial file, as a full mount would.
				tree.write = func(file *os.File, content []byte) (int, error) {
					written, err := file.Write(content[:1])
					if err != nil {
						t.Fatal(err)
					}
					return written, test.copyErr
				}
			}
			if err := tree.mountTree(); !errors.Is(err, test.mountErr) {
				t.Fatalf("mount error: %v", err)
			}
			if test.mountErr == nil {
				if err := tree.copyProbe(content); !errors.Is(err, test.copyErr) {
					t.Fatalf("copy error: %v", err)
				}
			}
			if test.leftover {
				if err := os.WriteFile(filepath.Join(directory, "leftover"), nil, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if test.replaceFile {
				// Renaming keeps the original inode allocated, so it cannot be reused.
				if os.Rename(tree.probe, tree.probe+".moved") != nil || os.WriteFile(tree.probe, content, 0755) != nil {
					t.Fatal("probe replacement failed")
				}
			}
			if got := strings.Join(tree.release(), "; "); got != test.want {
				t.Errorf("cleanup failures: got %q, want %q", got, test.want)
			}
			if unmounts != test.unmounts {
				t.Errorf("unmounts: got %d, want %d", unmounts, test.unmounts)
			}
			if _, err := os.Lstat(directory); (err == nil) != test.remains {
				t.Errorf("directory remains: %v, want %v", err == nil, test.remains)
			}
		})
	}
}

func TestNativeProducerChannel(t *testing.T) {
	if os.Getenv("GITHUB_ACTIONS") != "true" || os.Getenv("RUNNER_ENVIRONMENT") != "github-hosted" || os.Geteuid() != 0 {
		t.Fatal("disposable GitHub-hosted root fixture required")
	}
	probe := os.Getenv("GI_NATIVE_PROBE")
	info, err := os.Lstat(probe)
	if err != nil || !filepath.IsAbs(probe) || !info.Mode().IsRegular() || info.Size() > 16*1024*1024 {
		t.Fatal("invalid native probe")
	}
	const directory = "/run/llama-swap-observer"
	const socket = directory + "/activity.sock"
	if err := os.Mkdir(directory, 0755); err != nil {
		t.Fatal("fixture directory must be absent")
	}
	// Register cleanup before any subsequent operation can fail.
	tree := newFixtureTree(directory)
	t.Cleanup(func() {
		for _, failure := range tree.release() {
			t.Error(failure)
		}
	})
	// Hosted VMs disagree on whether /run allows execution: under a noexec /run the
	// copied probe cannot start and every case fails before it connects. The fixture
	// owns the mount the probe runs from instead of inheriting that host policy. The
	// 32 MiB bound exceeds the largest probe accepted above. This test leaves /run
	// itself as the host mounted it.
	if err := tree.mountTree(); err != nil {
		t.Fatal("fixture mount failed")
	}
	// Copy only the compiled fixture into this newly owned traversable directory.
	probeBytes, err := os.ReadFile(probe)
	if err != nil {
		t.Fatal("probe copy read failed")
	}
	if err := tree.copyProbe(probeBytes); err != nil {
		t.Fatal("probe copy failed")
	}
	probe = tree.probe
	identity := Identity{ProducerID: "llama-swap", InstanceSHA256: strings.Repeat("a", 64),
		BuildSHA256: strings.Repeat("b", 64), ConfigSHA256: strings.Repeat("c", 64)}
	run := func(t *testing.T, mode string) {
		t.Helper()
		started := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, probe, mode, strconv.Itoa(os.Getpid()))
		command.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 65534, Gid: 65534}}
		command.Env = []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin"}
		if err := command.Run(); err != nil {
			// The error names only the fixed probe path and its exit status or errno.
			t.Fatalf("native producer case failed: %s (%v)", mode, err)
		}
		if time.Since(started) > 1500*time.Millisecond {
			t.Fatal("native producer deadline exceeded")
		}
	}
	for _, mode := range []string{"busy", "idle", "unknown", "peer-pid", "peer-uid", "start", "instance", "build", "config"} {
		t.Run(mode, func(t *testing.T) {
			tracker := New()
			if mode == "busy" {
				tracker.Begin(Active)
				tracker.Begin(Queued)
				tracker.Begin(Loading)
			} else {
				handle := tracker.Begin(Active)
				handle.Finish()
			}
			if mode == "unknown" {
				tracker.Invalidate()
			}
			endpoint, err := Listen(socket, 65534, identity, tracker)
			if err != nil {
				t.Fatal("owned endpoint startup failed")
			}
			t.Cleanup(func() {
				if err := endpoint.Close(); err != nil {
					t.Error("owned endpoint cleanup failed")
				}
				if err := os.Chown(directory, 0, 0); err != nil {
					t.Error("directory ownership restore failed")
				}
			})
			// Make path ownership match the wrong expected UID while the actual
			// kernel peer remains root: the client must reach SO_PEERCRED refusal.
			if mode == "peer-uid" {
				if os.Chown(directory, 1, 1) != nil || os.Chown(socket, 1, 1) != nil {
					t.Fatal("synthetic chown failed")
				}
			}
			run(t, mode)
		})
	}
	for _, mode := range []string{"replay", "malformed", "oversize", "timeout", "path-changed"} {
		t.Run(mode, func(t *testing.T) {
			listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
			if err != nil {
				t.Fatal("synthetic endpoint startup failed")
			}
			listener.SetUnlinkOnClose(false)
			owned, err := os.Lstat(socket)
			if err != nil || os.Chmod(socket, 0666) != nil {
				t.Fatal("synthetic endpoint identity failed")
			}
			var workers sync.WaitGroup
			workers.Add(1)
			t.Cleanup(func() {
				listener.Close()
				workers.Wait()
				current, err := os.Lstat(socket)
				if err != nil || !os.SameFile(owned, current) {
					t.Error("synthetic endpoint replaced; cleanup refused")
					return
				}
				if err := os.Remove(socket); err != nil {
					t.Error("synthetic endpoint cleanup failed")
				}
			})
			go func() {
				defer workers.Done()
				previous := ""
				count := 1
				if mode == "replay" {
					count = 2
				}
				for i := 0; i < count; i++ {
					conn, err := listener.AcceptUnix()
					if err != nil {
						return
					}
					if err := conn.SetDeadline(time.Now().Add(time.Second)); err != nil {
						t.Error("synthetic connection deadline failed")
						conn.Close()
						return
					}
					request, err := bufio.NewReaderSize(conn, 128).ReadString('\n')
					if err != nil || len(request) != 74 || !strings.HasPrefix(request, "snapshot ") {
						conn.Close()
						return
					}
					nonce := request[9:73]
					switch mode {
					case "timeout":
						time.Sleep(650 * time.Millisecond)
					case "malformed":
						if _, err := conn.Write([]byte(`{"schemaVersion":1}` + "\n")); err != nil {
							t.Error("malformed fixture write failed")
						}
					case "oversize":
						if _, err := conn.Write([]byte(strings.Repeat("x", 2049))); err != nil {
							t.Error("oversize fixture write failed")
						}
					default:
						tracker := New()
						handle := tracker.Begin(Active)
						handle.Finish()
						if mode == "path-changed" {
							if err := os.Chmod(socket, 0600); err != nil {
								t.Error("path change fixture failed")
							}
						}
						if mode == "replay" && i == 1 {
							if nonce == previous {
								t.Error("nonce unexpectedly reused")
							}
							nonce = previous
						} else {
							previous = nonce
						}
						if err := json.NewEncoder(conn).Encode(receipt{SchemaVersion: 1, Identity: identity,
							Snapshot: tracker.Snapshot(), RequestNonceSHA256: nonce}); err != nil {
							t.Error("synthetic receipt write failed")
						}
					}
					conn.Close()
				}
			}()
			run(t, mode)
		})
	}
}
