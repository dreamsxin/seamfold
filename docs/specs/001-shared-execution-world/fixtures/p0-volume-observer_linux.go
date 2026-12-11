// Node-side volume observer for the Docker Desktop P0 experiment.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"regexp"
	"strings"
	"syscall"
	"unicode/utf8"
)

const maxBytes = 8 << 20
const maxFiles = 128
const executorUID = 65534

var uidPattern = regexp.MustCompile(`^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$`)

type entry struct {
	Path   string `json:"path"`
	Body   []byte `json:"body"`
	Device string `json:"device"`
	Inode  string `json:"inode"`
	CTime  string `json:"ctimeNs"`
}

type snapshot struct {
	Volume string  `json:"volume"`
	Files  []entry `json:"files"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	if len(os.Args) != 3 || !uidPattern.MatchString(os.Args[2]) {
		return fmt.Errorf("expected a volume operation and Pod UID")
	}
	operation := os.Args[1]
	volume := "projection"
	if operation == "release-start-gate" {
		volume = "control"
	}
	root, err := os.OpenRoot("/var/lib/kubelet/pods/" + os.Args[2] + "/volumes/kubernetes.io~empty-dir/" + volume)
	if err != nil {
		return err
	}
	defer root.Close()
	switch operation {
	case "seed":
		return seed(root)
	case "snapshot":
		result, err := capture(root)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(result)
	case "release-start-gate":
		f, err := root.OpenFile("start", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0444)
		if err != nil {
			return err
		}
		return f.Close()
	default:
		return fmt.Errorf("unsupported volume operation")
	}
}

func validPath(name string) bool {
	return name != "." && fs.ValidPath(name) && utf8.ValidString(name) && !strings.ContainsAny(name, "\\\x00")
}

func seed(root *os.Root) error {
	state, err := capture(root)
	if err != nil {
		return err
	}
	if len(state.Files) != 0 {
		return fmt.Errorf("projection is not empty")
	}
	var files []entry
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 12<<20)).Decode(&files); err != nil {
		return err
	}
	if len(files) > maxFiles {
		return fmt.Errorf("too many seed files")
	}
	total := 0
	dirs := map[string]bool{}
	for _, file := range files {
		total += len(file.Body)
		if !validPath(file.Path) || total > maxBytes {
			return fmt.Errorf("invalid projection seed")
		}
		if err := root.MkdirAll(path.Dir(file.Path), 0755); err != nil {
			return err
		}
		for parent := path.Dir(file.Path); parent != "."; parent = path.Dir(parent) {
			dirs[parent] = true
		}
		f, err := root.OpenFile(file.Path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0644)
		if err != nil {
			return err
		}
		_, writeErr := f.Write(file.Body)
		ownerErr := f.Chown(executorUID, executorUID)
		closeErr := f.Close()
		for _, err := range []error{writeErr, ownerErr, closeErr} {
			if err != nil {
				return err
			}
		}
	}
	for name := range dirs {
		if err := root.Lchown(name, executorUID, executorUID); err != nil {
			return err
		}
		// kubelet's fsGroup can make a new subdirectory inherit setgid.
		// Normalize the seed before the command container's gate opens.
		if err := root.Chmod(name, 0755); err != nil {
			return err
		}
	}
	return nil
}

func capture(root *os.Root) (snapshot, error) {
	base, err := root.Stat(".")
	if err != nil {
		return snapshot{}, err
	}
	stat := base.Sys().(*syscall.Stat_t)
	result := snapshot{Volume: fmt.Sprintf("%d:%d", stat.Dev, stat.Ino), Files: []entry{}}
	dirs := map[string]bool{}
	total := int64(0)
	err = fs.WalkDir(root.FS(), ".", func(name string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || name == "." {
			return walkErr
		}
		// Check the path returned by the directory walk before opening entries.
		if !validPath(name) || len(dirs) > maxFiles {
			return fmt.Errorf("invalid projection path")
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		meta := info.Sys().(*syscall.Stat_t)
		if meta.Dev != stat.Dev || info.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
			return fmt.Errorf("unsupported projection metadata")
		}
		if info.IsDir() {
			dirs[name] = false
			return nil
		}
		total += info.Size()
		if !info.Mode().IsRegular() || meta.Nlink != 1 || info.Mode().Perm() != 0644 || total > maxBytes || len(result.Files) >= maxFiles {
			return fmt.Errorf("unsupported or oversized projection file")
		}
		f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		defer f.Close()
		opened, err := f.Stat()
		if err != nil {
			return err
		}
		if !os.SameFile(info, opened) {
			return fmt.Errorf("projection changed while reading")
		}
		body, err := io.ReadAll(io.LimitReader(f, info.Size()+1))
		if err != nil {
			return err
		}
		after, err := f.Stat()
		if err != nil {
			return err
		}
		if int64(len(body)) != info.Size() || after.Size() != info.Size() || after.Sys().(*syscall.Stat_t).Ctim != meta.Ctim {
			return fmt.Errorf("projection changed while reading")
		}
		for parent := path.Dir(name); parent != "."; parent = path.Dir(parent) {
			dirs[parent] = true
		}
		result.Files = append(result.Files, entry{name, body, fmt.Sprint(meta.Dev), fmt.Sprint(meta.Ino), fmt.Sprint(meta.Ctim.Nano())})
		return nil
	})
	if err != nil {
		return snapshot{}, err
	}
	for _, populated := range dirs {
		if !populated {
			return snapshot{}, fmt.Errorf("empty directory cannot be published")
		}
	}
	return result, nil
}
