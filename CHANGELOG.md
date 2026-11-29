# 更新日志

## 2026-11-29

### 新增

- 新增「PDF」工具分类与「PDF 压缩」工具（`pdf-compress`）。
- 三档预设（轻度 / 均衡 / 强力）与自定义参数：目标 DPI、最大边长、JPEG 质量、PNG 类图片转 JPEG 开关。
- 压缩进度与取消、压缩前后大小 / 节省比例 / 页数 / 图片数量统计、逐图优化明细、一键下载。
- 中 / 英 / 日 / 俄四语言工具名称与描述，中文界面文案同步补充；README 与 sitemap 更新。

### 实现

- 纯前端处理，文件不上传：`pdf-lib` 解析和写回 PDF，Canvas 负责重采样，`fflate` 负责 Flate 压缩。
- 解析页面内容流与 Form XObject 的 `cm` / `Do`，按图片实际绘制面积和目标 DPI 计算目标尺寸，不按原像素盲目缩放。
- 只替换图片 XObject，字体、文本、矢量图形、页面结构及其他对象保持不变。
- 支持 DCT / JPEG、Flate（PNG / TIFF predictor）、ASCII85、ASCIIHex、RunLength，以及 DeviceGray / RGB / CMYK / ICCBased / Indexed 色彩空间。
- 带 SMask 的透明图片同步缩放 alpha 通道，并用无损 Flate 重编码，避免透明边缘发黑。
- 保存后重新解析校验页数与文件结构；若重写后体积反而变大，自动回退原始文件。

### 验证

- 21.2 MB 简历（Flate 大图）：约 607 KB（约 -97%）。
- 3.2 MB / 27 页手册（JPEG 图）：1.7 MB（-48%）。
- 6.4 MB / 847 页文档：5.76 MB（-13.5%，约 4.8 秒）。
- 带透明图片的 PDF：1.4 MB → 227 KB（-84%），透明区域与矢量内容正常。
- `pnpm build` 通过。

### 依赖

- 新增 `pdf-lib@^1.17.1`。

### 已知限制

- 加密 PDF 需要先移除密码保护。
- JPEG 2000、JBIG2、CCITT 图像无法在浏览器解码，会被跳过并保留原图。
- 任何修改都会使 PDF 的数字签名失效。
