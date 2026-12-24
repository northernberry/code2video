# 工程验收材料与来源

这里是六个公开的 Remotion 动画组件、两个很薄的测试宿主和我们自己写的契约；不是六份独立作者的完整视频工程。开发和验收共同使用这六个已知项目化组件，不是盲测集。两个宿主被复制到临时目录，那里没有本仓的 scenes、contracts 或 node_modules。验收以固定的 4.0.550 运行环境编译它们。

| 来源 | 归属与版本 | 原始文件及改动 |
| --- | --- | --- |
| RVE | [React Video Editor：固定版本及许可声明](https://github.com/reactvideoeditor/remotion-templates/blob/6209b724798e48ff395f8df1a6fa2d26082372b5/README.md#license) | templates/lower-third.tsx、progress-bars.tsx、countdown-timer.tsx 均保留原文件头及逐字节内容；README 保留原声明 |
| Lifeprompt | [Lifeprompt：固定版本 MIT 许可](https://github.com/lifeprompt-team/remotion-scenes/blob/02c7a84241da7010b5f59c420b0110aafd1d6f0d/LICENSE) | DataBarChart、ShapeCircularProgress、UIToggle 以及共用颜色/插值等保留原字节；common/fonts.ts 是唯一替换的依赖：改用离线系统字体，明确不验字体呈现或字形宽度 |

上游不存在我们的 host、任务 brief 或故障标签。entry.tsx 是我们写的注册入口；嵌套时间轴、可选偏移、明确的窗口长度、一个本地 SVG 测量标记以及故障注入在宿主或输入参数上，不改上游组件。来自公共源的组件没有运行安装脚本、没有拉取素材；验收时不允许外部网络。

**预注册。** freeze.json 锁定上游 git blob、宿主、选择器、契约与 geometry.json（测量前人工按源码确定的解析标注；不是独立人类标注）。几何只验明确的锚点/尺寸，不将没有标注的像素算正确；时间对每个完整窗口精确到帧。面板保留原始逐帧 DOM 状态、每场标签误差、故障位置和无法验证的记录。多个变体不增加独立场景数。

**十题工程样本池。** 保留上述六个组件不动，从相同两个上游提交各纳入两份不同作品：RVE 的 QuoteCard、LogoFadeReveal；Lifeprompt 的 TextCounter、DataStatsCards。[扩展锁](extension-lock.json)逐个绑定上游 git blob，沿用各自许可/归属；四份文件字节与上游相同。src/bank.mjs 给每个作品加一个本地注册宿主与角标要求，工程故障为一个主要时间/位置/规格偏差及一个通用角标越界。十个角标故障复用同一种规则，不是十种不同失败机制；不是自然用户分布。
