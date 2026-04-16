# DropShelf

> A self-hosted LAN file drop station for fast browser uploads, folder transfer, preview, and server-side remote downloads.

`DropShelf` 是一个用 Go 编写的轻量文件投递站：启动后会在局域网内暴露一个网页入口，另一台电脑只要打开浏览器，就可以上传文件、上传整个文件夹、浏览文件列表、在线预览，或者让服务端直接从远程 URL 拉取文件。

## 功能亮点

- 局域网网页访问，无需安装前端依赖
- 支持单文件上传和文件夹上传
- 支持高速并发直传，优先保证速度与稳定性
- 支持文件列表浏览、单文件下载、删除、新建文件夹
- 支持图片、视频、音频、PDF、常见文本文件预览
- 支持服务端远程下载，不占用浏览器上传带宽
- 刷新页面后自动恢复上次所在目录
- 文件列表默认显示最通用的文件时间信息

## 适用场景

- 局域网里给另一台电脑临时开放一个上传入口
- 批量导入图片素材、视频素材、项目文件夹
- 在没有 NAS、没有对象存储的情况下快速共享文件
- 让服务端直接下载远程文件到指定目录

## 技术栈

- 后端：Go
- 前端：原生 HTML / CSS / JavaScript
- 部署方式：单个 Go 服务，内嵌静态资源

## 快速开始

### 1. 准备配置文件

将 `config.example.json` 复制为 `config.json`，按需修改监听地址和存储目录。

配置文件查找顺序：

1. 当前工作目录下的 `config.json`
2. 可执行文件所在目录下的 `config.json`

### 2. 运行项目

```bash
go run .
```

或构建后运行：

```bash
go build -o dist/dropshelf.exe .
./dist/dropshelf.exe
```

启动后控制台会输出可访问地址，例如：

```text
http://192.168.1.20:8000
```

将这个地址发给局域网内的另一台电脑，即可打开上传页面。

## 配置说明

示例配置：

```json
{
  "listen_addr": ":8000",
  "storage_dir": "D:/fileio-storage",
  "remote_download_timeout_minutes": 60
}
```

字段说明：

- `listen_addr`：服务监听地址，默认 `:8000`
- `storage_dir`：文件存储目录，可以是绝对路径，也可以是相对路径
- `remote_download_timeout_minutes`：远程下载任务超时时间，单位分钟

## 使用说明

### 上传文件

- 点击“上传文件”选择一个或多个文件
- 浏览器会并发上传，提高局域网传输效率

### 上传文件夹

- 点击“上传文件夹”
- 浏览器会保留文件夹相对路径结构

### 浏览和管理文件

- 单击文件或文件夹可选中
- 双击文件夹进入目录
- 文件支持预览和下载
- 支持新建文件夹和删除选中项

### 远程下载

- 点击“远程下载”
- 输入 URL
- 服务端会直接将目标文件下载到当前目录

## 开发说明

项目结构很简单：

```text
.
├── main.go
├── config.example.json
└── static
    ├── index.html
    ├── app.css
    └── app.js
```

前端资源通过 Go `embed` 打包，不依赖 Node.js 或额外构建流程。

## 后续可扩展方向

- 拖拽上传
- 批量下载打包
- 访问密码或临时分享码
- 上传历史和操作日志
- 原生桌面客户端模式
