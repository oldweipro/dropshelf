package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	pathpkg "path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

//go:embed static/*
var staticFiles embed.FS

const (
	defaultListenAddr                = ":8000"
	defaultStorageDir                = "./files"
	defaultRemoteDownloadTimeoutMins = 60
	uploadBufferSize                 = 2 << 20
	configFileName                   = "config.json"
)

var version = "v1.0.0"

// FileInfo 文件信息结构
type FileInfo struct {
	Name  string    `json:"name"`
	Size  int64     `json:"size"`
	Time  time.Time `json:"time"`
	IsDir bool      `json:"isDir"`
	Path  string    `json:"path"`
}

// Response 通用响应结构
type Response struct {
	Code    int         `json:"code"`
	Message string      `json:"message"`
	Data    interface{} `json:"data,omitempty"`
}

type AppConfig struct {
	ListenAddr                   string `json:"listen_addr"`
	StorageDir                   string `json:"storage_dir"`
	RemoteDownloadTimeoutMinutes int    `json:"remote_download_timeout_minutes"`
}

type RuntimeConfig struct {
	ListenAddr            string
	BaseDir               string
	ConfigPath            string
	RemoteDownloadTimeout time.Duration
}

type ServerInfo struct {
	Listen              string   `json:"listen"`
	URLs                []string `json:"urls"`
	BaseDir             string   `json:"baseDir"`
	ConfigPath          string   `json:"configPath,omitempty"`
	Version             string   `json:"version"`
	RemoteDownloadAlive bool     `json:"remoteDownloadAlive"`
}

type SaveOptions struct {
	SizeHint int64
	Progress func(written int64)
}

type RemoteDownloadRequest struct {
	URL  string `json:"url"`
	Path string `json:"path"`
	Name string `json:"name"`
}

type RemoteDownloadSnapshot struct {
	ID            string     `json:"id"`
	URL           string     `json:"url"`
	Path          string     `json:"path"`
	Name          string     `json:"name"`
	SavedPath     string     `json:"savedPath"`
	Status        string     `json:"status"`
	Error         string     `json:"error,omitempty"`
	BytesReceived int64      `json:"bytesReceived"`
	TotalBytes    int64      `json:"totalBytes"`
	StartedAt     time.Time  `json:"startedAt"`
	FinishedAt    *time.Time `json:"finishedAt,omitempty"`
}

type RemoteDownloadTask struct {
	mu       sync.RWMutex
	snapshot RemoteDownloadSnapshot
}

type RemoteDownloadStore struct {
	mu    sync.RWMutex
	tasks map[string]*RemoteDownloadTask
}

var (
	runtimeConfig RuntimeConfig
	baseDir       string
	accessURLs    []string
	copyPool      = sync.Pool{
		New: func() any {
			return make([]byte, uploadBufferSize)
		},
	}
	downloadStore     = NewRemoteDownloadStore()
	downloadTaskCount uint64
	remoteHTTPClient  = &http.Client{
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: (&net.Dialer{
				Timeout:   30 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          100,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ExpectContinueTimeout: 1 * time.Second,
			ResponseHeaderTimeout: 30 * time.Second,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("重定向次数过多")
			}
			return nil
		},
	}
)

func main() {
	cfg, err := loadConfig()
	if err != nil {
		fmt.Printf("加载配置失败: %v\n", err)
		return
	}
	runtimeConfig = cfg
	baseDir = cfg.BaseDir

	if err := os.MkdirAll(baseDir, 0755); err != nil {
		fmt.Printf("创建文件目录失败: %v\n", err)
		return
	}

	accessURLs = discoverAccessURLs(cfg.ListenAddr)

	mux := http.NewServeMux()
	fs := http.FileServer(http.FS(staticFiles))
	mux.Handle("/static/", fs)
	mux.HandleFunc("/api/files", handleFiles)
	mux.HandleFunc("/api/upload", handleUpload)
	mux.HandleFunc("/api/upload/raw", handleRawUpload)
	mux.HandleFunc("/api/download", handleDownload)
	mux.HandleFunc("/api/preview", handlePreview)
	mux.HandleFunc("/api/delete", handleDelete)
	mux.HandleFunc("/api/mkdir", handleMkdir)
	mux.HandleFunc("/api/server-info", handleServerInfo)
	mux.HandleFunc("/api/remote-download", handleRemoteDownload)
	mux.HandleFunc("/", handleIndex)

	fmt.Println("文件管理服务器启动...")
	fmt.Println("当前版本:", version)
	fmt.Println("文件存储目录:", baseDir)
	if cfg.ConfigPath != "" {
		fmt.Println("配置文件:", cfg.ConfigPath)
	} else {
		fmt.Println("配置文件: 未找到，使用默认配置")
	}
	fmt.Println("上传入口:")
	for _, accessURL := range accessURLs {
		fmt.Println(" -", accessURL)
	}

	server := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}

	if err := server.ListenAndServe(); err != nil {
		fmt.Printf("服务器启动失败: %v\n", err)
	}
}

func handleIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}

	data, err := staticFiles.ReadFile("static/index.html")
	if err != nil {
		http.Error(w, "页面加载失败", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(data)
}

func handleServerInfo(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	writeJSON(w, Response{
		Code:    0,
		Message: "success",
		Data: ServerInfo{
			Listen:              runtimeConfig.ListenAddr,
			URLs:                accessURLs,
			BaseDir:             baseDir,
			ConfigPath:          runtimeConfig.ConfigPath,
			Version:             version,
			RemoteDownloadAlive: true,
		},
	})
}

// handleFiles 获取文件列表
func handleFiles(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	virtualPath := normalizeVirtualPath(r.URL.Query().Get("path"))
	fullPath, err := resolvePath(virtualPath)
	if err != nil {
		writeJSON(w, Response{Code: 403, Message: err.Error()})
		return
	}

	entries, err := os.ReadDir(fullPath)
	if err != nil {
		writeJSON(w, Response{Code: 500, Message: "读取目录失败: " + err.Error()})
		return
	}

	files := make([]FileInfo, 0, len(entries))
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue
		}

		files = append(files, FileInfo{
			Name:  entry.Name(),
			Size:  info.Size(),
			Time:  info.ModTime(),
			IsDir: entry.IsDir(),
			Path:  joinVirtualPath(virtualPath, entry.Name()),
		})
	}

	sort.Slice(files, func(i, j int) bool {
		if files[i].IsDir != files[j].IsDir {
			return files[i].IsDir
		}
		return strings.ToLower(files[i].Name) < strings.ToLower(files[j].Name)
	})

	writeJSON(w, Response{Code: 0, Message: "success", Data: files})
}

// handleUpload 兼容旧版 multipart 上传，同时支持批量文件
func handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	virtualPath := normalizeVirtualPath(r.URL.Query().Get("path"))
	reader, err := r.MultipartReader()
	if err != nil {
		writeJSON(w, Response{Code: 400, Message: "解析表单失败: " + err.Error()})
		return
	}

	uploadedCount := 0
	var totalSize int64

	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			writeJSON(w, Response{Code: 400, Message: "读取上传内容失败: " + err.Error()})
			return
		}

		if part.FileName() == "" {
			_ = part.Close()
			continue
		}

		targetPath, err := resolveUploadTarget(virtualPath, part.FileName())
		if err != nil {
			_ = part.Close()
			writeJSON(w, Response{Code: 403, Message: err.Error()})
			return
		}

		written, err := saveStreamToFile(targetPath, part, SaveOptions{})
		_ = part.Close()
		if err != nil {
			writeJSON(w, Response{Code: 500, Message: "保存文件失败: " + err.Error()})
			return
		}

		uploadedCount++
		totalSize += written
	}

	if uploadedCount == 0 {
		writeJSON(w, Response{Code: 400, Message: "未找到可上传的文件"})
		return
	}

	writeJSON(w, Response{
		Code:    0,
		Message: "上传成功",
		Data: map[string]interface{}{
			"count": uploadedCount,
			"size":  totalSize,
		},
	})
}

// handleRawUpload 高速流式上传接口
func handleRawUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPut && r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	virtualPath := normalizeVirtualPath(r.URL.Query().Get("path"))
	fileName := r.URL.Query().Get("name")
	if fileName == "" {
		fileName = r.Header.Get("X-File-Name")
	}

	targetPath, err := resolveUploadTarget(virtualPath, fileName)
	if err != nil {
		writeJSON(w, Response{Code: 403, Message: err.Error()})
		return
	}

	defer r.Body.Close()
	written, err := saveStreamToFile(targetPath, r.Body, SaveOptions{
		SizeHint: r.ContentLength,
	})
	if err != nil {
		writeJSON(w, Response{Code: 500, Message: "保存文件失败: " + err.Error()})
		return
	}

	responseData := map[string]interface{}{
		"name": pathpkg.Base(strings.ReplaceAll(fileName, "\\", "/")),
		"size": written,
	}

	writeJSON(w, Response{
		Code:    0,
		Message: "上传成功",
		Data:    responseData,
	})
}

// handleDownload 处理文件下载
func handleDownload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	virtualPath := normalizeVirtualPath(r.URL.Query().Get("path"))
	if virtualPath == "/" {
		http.Error(w, "路径不能为空", http.StatusBadRequest)
		return
	}

	fullPath, err := resolvePath(virtualPath)
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}

	info, err := os.Stat(fullPath)
	if err != nil {
		http.Error(w, "文件不存在", http.StatusNotFound)
		return
	}

	if info.IsDir() {
		http.Error(w, "不能下载目录", http.StatusBadRequest)
		return
	}

	setDispositionHeader(w, "attachment", info.Name())
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", info.Size()))
	http.ServeFile(w, r, fullPath)
}

func handlePreview(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	virtualPath := normalizeVirtualPath(r.URL.Query().Get("path"))
	if virtualPath == "/" {
		http.Error(w, "路径不能为空", http.StatusBadRequest)
		return
	}

	fullPath, err := resolvePath(virtualPath)
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}

	info, err := os.Stat(fullPath)
	if err != nil {
		http.Error(w, "文件不存在", http.StatusNotFound)
		return
	}

	if info.IsDir() {
		http.Error(w, "不能预览目录", http.StatusBadRequest)
		return
	}

	if err := serveFileInline(w, r, fullPath, info); err != nil {
		http.Error(w, "预览失败: "+err.Error(), http.StatusInternalServerError)
	}
}

// handleDelete 处理文件/目录删除
func handleDelete(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, Response{Code: 400, Message: "解析请求失败"})
		return
	}

	targetPath, err := resolvePath(req.Path)
	if err != nil {
		writeJSON(w, Response{Code: 403, Message: err.Error()})
		return
	}

	if filepath.Clean(targetPath) == filepath.Clean(baseDir) {
		writeJSON(w, Response{Code: 403, Message: "不能删除根目录"})
		return
	}

	if err := os.RemoveAll(targetPath); err != nil {
		writeJSON(w, Response{Code: 500, Message: "删除失败: " + err.Error()})
		return
	}

	writeJSON(w, Response{Code: 0, Message: "删除成功"})
}

// handleMkdir 创建目录
func handleMkdir(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Path string `json:"path"`
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, Response{Code: 400, Message: "解析请求失败"})
		return
	}

	parentPath, err := resolvePath(req.Path)
	if err != nil {
		writeJSON(w, Response{Code: 403, Message: err.Error()})
		return
	}

	name, err := sanitizeFolderName(req.Name)
	if err != nil {
		writeJSON(w, Response{Code: 400, Message: err.Error()})
		return
	}

	targetPath, err := ensureWithinBase(filepath.Join(parentPath, name))
	if err != nil {
		writeJSON(w, Response{Code: 403, Message: err.Error()})
		return
	}

	if err := os.MkdirAll(targetPath, 0755); err != nil {
		writeJSON(w, Response{Code: 500, Message: "创建目录失败: " + err.Error()})
		return
	}

	writeJSON(w, Response{Code: 0, Message: "创建成功"})
}

func handleRemoteDownload(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		handleRemoteDownloadStart(w, r)
	case http.MethodGet:
		handleRemoteDownloadStatus(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func handleRemoteDownloadStart(w http.ResponseWriter, r *http.Request) {
	var req RemoteDownloadRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, Response{Code: 400, Message: "解析请求失败"})
		return
	}

	virtualPath := normalizeVirtualPath(req.Path)
	fileName, err := resolveRemoteFileName(req.URL, req.Name)
	if err != nil {
		writeJSON(w, Response{Code: 400, Message: err.Error()})
		return
	}

	targetPath, err := resolveUploadTarget(virtualPath, fileName)
	if err != nil {
		writeJSON(w, Response{Code: 403, Message: err.Error()})
		return
	}

	task := downloadStore.Create(req.URL, virtualPath, fileName)
	go runRemoteDownload(task, targetPath)

	writeJSON(w, Response{
		Code:    0,
		Message: "远程下载已开始",
		Data:    task.Snapshot(),
	})
}

func handleRemoteDownloadStatus(w http.ResponseWriter, r *http.Request) {
	taskID := strings.TrimSpace(r.URL.Query().Get("id"))
	if taskID == "" {
		writeJSON(w, Response{
			Code:    0,
			Message: "success",
			Data:    downloadStore.List(),
		})
		return
	}

	task, ok := downloadStore.Get(taskID)
	if !ok {
		writeJSON(w, Response{Code: 404, Message: "任务不存在"})
		return
	}

	writeJSON(w, Response{
		Code:    0,
		Message: "success",
		Data:    task.Snapshot(),
	})
}

func normalizeVirtualPath(raw string) string {
	cleaned := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if cleaned == "" {
		return "/"
	}
	if !strings.HasPrefix(cleaned, "/") {
		cleaned = "/" + cleaned
	}
	cleaned = pathpkg.Clean(cleaned)
	if cleaned == "." {
		return "/"
	}
	return cleaned
}

func joinVirtualPath(parent, name string) string {
	return pathpkg.Join(normalizeVirtualPath(parent), name)
}

func resolvePath(raw string) (string, error) {
	virtualPath := normalizeVirtualPath(raw)
	if virtualPath == "/" {
		return baseDir, nil
	}

	targetPath := filepath.Join(baseDir, filepath.FromSlash(strings.TrimPrefix(virtualPath, "/")))
	return ensureWithinBase(targetPath)
}

func resolveUploadTarget(rawDir, rawName string) (string, error) {
	parentPath, err := resolvePath(rawDir)
	if err != nil {
		return "", err
	}

	relativeName := strings.TrimSpace(strings.ReplaceAll(rawName, "\\", "/"))
	relativeName = strings.TrimPrefix(relativeName, "/")
	relativeName = pathpkg.Clean(relativeName)

	switch {
	case relativeName == "", relativeName == ".", relativeName == "..":
		return "", errors.New("文件名不能为空")
	case strings.HasPrefix(relativeName, "../"):
		return "", errors.New("文件名非法")
	case strings.Contains(relativeName, "\x00"):
		return "", errors.New("文件名非法")
	}

	targetPath := filepath.Join(parentPath, filepath.FromSlash(relativeName))
	return ensureWithinBase(targetPath)
}

func resolveRemoteFileName(rawURL, rawName string) (string, error) {
	parsedURL, err := url.ParseRequestURI(strings.TrimSpace(rawURL))
	if err != nil {
		return "", errors.New("下载地址格式不正确")
	}
	if parsedURL.Scheme != "http" && parsedURL.Scheme != "https" {
		return "", errors.New("仅支持 http 或 https 下载")
	}

	if trimmedName := strings.TrimSpace(rawName); trimmedName != "" {
		return trimmedName, nil
	}

	name := pathpkg.Base(parsedURL.Path)
	if decodedName, err := url.PathUnescape(name); err == nil && decodedName != "" {
		name = decodedName
	}

	if name == "" || name == "." || name == "/" {
		name = fmt.Sprintf("download-%s.bin", time.Now().Format("20060102-150405"))
	}

	return name, nil
}

func sanitizeFolderName(name string) (string, error) {
	cleaned := strings.TrimSpace(strings.ReplaceAll(name, "\\", "/"))
	switch {
	case cleaned == "":
		return "", errors.New("请输入文件夹名称")
	case cleaned == ".", cleaned == "..":
		return "", errors.New("文件夹名称非法")
	case strings.Contains(cleaned, "/"):
		return "", errors.New("文件夹名称不能包含路径分隔符")
	case strings.Contains(cleaned, "\x00"):
		return "", errors.New("文件夹名称非法")
	}
	return cleaned, nil
}

func ensureWithinBase(targetPath string) (string, error) {
	cleanBase := filepath.Clean(baseDir)
	cleanTarget := filepath.Clean(targetPath)

	rel, err := filepath.Rel(cleanBase, cleanTarget)
	if err != nil {
		return "", err
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", errors.New("非法路径")
	}

	return cleanTarget, nil
}

func saveStreamToFile(targetPath string, src io.Reader, opts SaveOptions) (written int64, err error) {
	if err := os.MkdirAll(filepath.Dir(targetPath), 0755); err != nil {
		return 0, err
	}

	tempPath := fmt.Sprintf("%s.uploading-%d", targetPath, time.Now().UnixNano())
	file, err := os.OpenFile(tempPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0644)
	if err != nil {
		return 0, err
	}

	cleanupTemp := true
	defer func() {
		if file != nil {
			closeErr := file.Close()
			if err == nil && closeErr != nil {
				err = closeErr
			}
		}
		if cleanupTemp {
			_ = os.Remove(tempPath)
		}
	}()

	if opts.SizeHint > 0 {
		if err = file.Truncate(opts.SizeHint); err != nil {
			return 0, err
		}
		if _, err = file.Seek(0, io.SeekStart); err != nil {
			return 0, err
		}
	}

	buf := copyPool.Get().([]byte)
	defer copyPool.Put(buf)

	for {
		readBytes, readErr := src.Read(buf)
		if readBytes > 0 {
			totalWritten := 0
			for totalWritten < readBytes {
				writeBytes, writeErr := file.Write(buf[totalWritten:readBytes])
				if writeBytes > 0 {
					totalWritten += writeBytes
					written += int64(writeBytes)
					if opts.Progress != nil {
						opts.Progress(written)
					}
				}
				if writeErr != nil {
					return 0, writeErr
				}
				if writeBytes == 0 {
					return 0, io.ErrShortWrite
				}
			}
		}

		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return 0, readErr
		}
	}

	if opts.SizeHint > 0 {
		if err = file.Truncate(written); err != nil {
			return 0, err
		}
	}

	if err = file.Close(); err != nil {
		return 0, err
	}
	file = nil

	info, statErr := os.Stat(targetPath)
	if statErr == nil {
		if info.IsDir() {
			return 0, errors.New("目标路径已存在同名目录")
		}
		if err = os.Remove(targetPath); err != nil {
			return 0, err
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return 0, statErr
	}

	if err = os.Rename(tempPath, targetPath); err != nil {
		return 0, err
	}

	cleanupTemp = false
	return written, nil
}

func loadConfig() (RuntimeConfig, error) {
	config := AppConfig{
		ListenAddr:                   defaultListenAddr,
		StorageDir:                   defaultStorageDir,
		RemoteDownloadTimeoutMinutes: defaultRemoteDownloadTimeoutMins,
	}

	configPath, configBaseDir, err := discoverConfigPath()
	if err != nil {
		return RuntimeConfig{}, err
	}

	if configPath != "" {
		file, err := os.Open(configPath)
		if err != nil {
			return RuntimeConfig{}, err
		}
		defer file.Close()

		if err := json.NewDecoder(file).Decode(&config); err != nil {
			return RuntimeConfig{}, err
		}
	}

	if configBaseDir == "" {
		configBaseDir, err = os.Getwd()
		if err != nil {
			return RuntimeConfig{}, err
		}
	}

	listenAddr := strings.TrimSpace(config.ListenAddr)
	if listenAddr == "" {
		listenAddr = defaultListenAddr
	}

	storageDir := strings.TrimSpace(config.StorageDir)
	if storageDir == "" {
		storageDir = defaultStorageDir
	}
	if !filepath.IsAbs(storageDir) {
		storageDir = filepath.Join(configBaseDir, storageDir)
	}
	absBaseDir, err := filepath.Abs(storageDir)
	if err != nil {
		return RuntimeConfig{}, err
	}

	timeoutMinutes := config.RemoteDownloadTimeoutMinutes
	if timeoutMinutes <= 0 {
		timeoutMinutes = defaultRemoteDownloadTimeoutMins
	}

	return RuntimeConfig{
		ListenAddr:            listenAddr,
		BaseDir:               absBaseDir,
		ConfigPath:            configPath,
		RemoteDownloadTimeout: time.Duration(timeoutMinutes) * time.Minute,
	}, nil
}

func discoverConfigPath() (configPath, configBaseDir string, err error) {
	candidates := make([]string, 0, 2)

	if cwd, cwdErr := os.Getwd(); cwdErr == nil {
		candidates = append(candidates, filepath.Join(cwd, configFileName))
	}

	if exePath, exeErr := os.Executable(); exeErr == nil {
		exeDir := filepath.Dir(exePath)
		exeCandidate := filepath.Join(exeDir, configFileName)
		duplicate := false
		for _, candidate := range candidates {
			if strings.EqualFold(candidate, exeCandidate) {
				duplicate = true
				break
			}
		}
		if !duplicate {
			candidates = append(candidates, exeCandidate)
		}
	}

	for _, candidate := range candidates {
		info, statErr := os.Stat(candidate)
		if statErr == nil && !info.IsDir() {
			return candidate, filepath.Dir(candidate), nil
		}
		if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
			return "", "", statErr
		}
	}

	if len(candidates) > 0 {
		return "", filepath.Dir(candidates[0]), nil
	}

	return "", "", nil
}

func serveFileInline(w http.ResponseWriter, r *http.Request, fullPath string, info os.FileInfo) error {
	file, err := os.Open(fullPath)
	if err != nil {
		return err
	}
	defer file.Close()

	head := make([]byte, 512)
	readBytes, readErr := file.Read(head)
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return readErr
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return err
	}

	contentType := mime.TypeByExtension(strings.ToLower(filepath.Ext(info.Name())))
	if contentType == "" {
		contentType = http.DetectContentType(head[:readBytes])
	}
	if strings.HasPrefix(contentType, "text/") && !strings.Contains(strings.ToLower(contentType), "charset=") {
		contentType += "; charset=utf-8"
	}

	setDispositionHeader(w, "inline", info.Name())
	w.Header().Set("Content-Type", contentType)
	http.ServeContent(w, r, info.Name(), info.ModTime(), file)
	return nil
}

func setDispositionHeader(w http.ResponseWriter, disposition, fileName string) {
	value := mime.FormatMediaType(disposition, map[string]string{"filename": fileName})
	if value == "" {
		value = fmt.Sprintf("%s; filename=%q", disposition, fileName)
	}
	w.Header().Set("Content-Disposition", value)
}

func discoverAccessURLs(listenAddr string) []string {
	host, port := splitHostPort(listenAddr)
	seen := make(map[string]struct{})
	urls := make([]string, 0, 8)

	addURL := func(rawHost string) {
		rawHost = strings.TrimSpace(rawHost)
		if rawHost == "" {
			return
		}
		urlValue := fmt.Sprintf("http://%s:%s", rawHost, port)
		if _, ok := seen[urlValue]; ok {
			return
		}
		seen[urlValue] = struct{}{}
		urls = append(urls, urlValue)
	}

	if host != "" && host != "0.0.0.0" && host != "::" {
		addURL(host)
		return urls
	}

	addURL("localhost")
	addURL("127.0.0.1")

	ifaces, err := net.Interfaces()
	if err != nil {
		return urls
	}

	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}

		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}

		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}

			ipv4 := ip.To4()
			if ipv4 == nil || ipv4.IsLoopback() {
				continue
			}

			addURL(ipv4.String())
		}
	}

	sort.Slice(urls, func(i, j int) bool {
		localI := strings.Contains(urls[i], "localhost") || strings.Contains(urls[i], "127.0.0.1")
		localJ := strings.Contains(urls[j], "localhost") || strings.Contains(urls[j], "127.0.0.1")
		if localI != localJ {
			return !localI
		}
		return urls[i] < urls[j]
	})

	return urls
}

func splitHostPort(listenAddr string) (host, port string) {
	if strings.TrimSpace(listenAddr) == "" {
		return "", "8000"
	}

	if strings.HasPrefix(listenAddr, ":") {
		return "", strings.TrimPrefix(listenAddr, ":")
	}

	host, port, err := net.SplitHostPort(listenAddr)
	if err == nil {
		if host == "" {
			host = ""
		}
		return host, port
	}

	return "", "8000"
}

func runRemoteDownload(task *RemoteDownloadTask, targetPath string) {
	task.MarkRunning()

	ctx := context.Background()
	var cancel context.CancelFunc
	if runtimeConfig.RemoteDownloadTimeout > 0 {
		ctx, cancel = context.WithTimeout(ctx, runtimeConfig.RemoteDownloadTimeout)
		defer cancel()
	}

	snapshot := task.Snapshot()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, snapshot.URL, nil)
	if err != nil {
		task.MarkFailed(err)
		return
	}
	req.Header.Set("User-Agent", "fileio/1.0")

	resp, err := remoteHTTPClient.Do(req)
	if err != nil {
		task.MarkFailed(err)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		task.MarkFailed(fmt.Errorf("远程响应状态异常: %s", resp.Status))
		return
	}

	totalBytes := resp.ContentLength
	if totalBytes < 0 {
		totalBytes = 0
	}
	task.SetTotalBytes(totalBytes)

	written, err := saveStreamToFile(targetPath, resp.Body, SaveOptions{
		SizeHint: resp.ContentLength,
		Progress: task.SetProgress,
	})
	if err != nil {
		task.MarkFailed(err)
		return
	}

	task.MarkCompleted(written)
}

func NewRemoteDownloadStore() *RemoteDownloadStore {
	return &RemoteDownloadStore{
		tasks: make(map[string]*RemoteDownloadTask),
	}
}

func (s *RemoteDownloadStore) Create(rawURL, virtualPath, fileName string) *RemoteDownloadTask {
	taskID := fmt.Sprintf("dl-%d-%d", time.Now().UnixNano(), atomic.AddUint64(&downloadTaskCount, 1))
	task := &RemoteDownloadTask{
		snapshot: RemoteDownloadSnapshot{
			ID:        taskID,
			URL:       rawURL,
			Path:      virtualPath,
			Name:      fileName,
			SavedPath: joinVirtualPath(virtualPath, fileName),
			Status:    "queued",
			StartedAt: time.Now(),
		},
	}

	s.mu.Lock()
	s.tasks[taskID] = task
	s.mu.Unlock()

	return task
}

func (s *RemoteDownloadStore) Get(taskID string) (*RemoteDownloadTask, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	task, ok := s.tasks[taskID]
	return task, ok
}

func (s *RemoteDownloadStore) List() []RemoteDownloadSnapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()

	result := make([]RemoteDownloadSnapshot, 0, len(s.tasks))
	for _, task := range s.tasks {
		result = append(result, task.Snapshot())
	}

	sort.Slice(result, func(i, j int) bool {
		return result[i].StartedAt.After(result[j].StartedAt)
	})

	return result
}

func (t *RemoteDownloadTask) Snapshot() RemoteDownloadSnapshot {
	t.mu.RLock()
	defer t.mu.RUnlock()

	return t.snapshot
}

func (t *RemoteDownloadTask) MarkRunning() {
	t.mu.Lock()
	defer t.mu.Unlock()

	t.snapshot.Status = "downloading"
}

func (t *RemoteDownloadTask) SetTotalBytes(totalBytes int64) {
	t.mu.Lock()
	defer t.mu.Unlock()

	t.snapshot.TotalBytes = totalBytes
}

func (t *RemoteDownloadTask) SetProgress(written int64) {
	t.mu.Lock()
	defer t.mu.Unlock()

	t.snapshot.BytesReceived = written
}

func (t *RemoteDownloadTask) MarkCompleted(written int64) {
	now := time.Now()

	t.mu.Lock()
	defer t.mu.Unlock()

	t.snapshot.Status = "completed"
	t.snapshot.BytesReceived = written
	if t.snapshot.TotalBytes == 0 {
		t.snapshot.TotalBytes = written
	}
	t.snapshot.FinishedAt = &now
}

func (t *RemoteDownloadTask) MarkFailed(err error) {
	now := time.Now()

	t.mu.Lock()
	defer t.mu.Unlock()

	t.snapshot.Status = "failed"
	t.snapshot.Error = err.Error()
	t.snapshot.FinishedAt = &now
}

// writeJSON 写入JSON响应
func writeJSON(w http.ResponseWriter, data interface{}) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(data)
}
