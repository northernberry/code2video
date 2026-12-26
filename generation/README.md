# 生成端 G0–G2｜独立首稿

参考 [方法总览](../docs/method-overview.md)。本目录包含最新三层统一 2D/3D 关系生成、双向音轨与音画验证管线 `generation/rig/`（见根 [README](../README.md)）以及早期离线首稿原型 `draft.mjs`。离线请求、计划校验、关系计算和 Remotion 源文件打包可独立运行。**没有内置推理或付费调用**；gears 是人工写好的演示响应，不能据此估计真实作者的创作质量。所有命令从仓库根目录执行，沿用已有 Node 和依赖。不要在工作机渲染未审代码。

~~~sh
node generation/draft.mjs request generation/gears/brief.json
node generation/draft.mjs plan generation/gears/brief.json generation/gears/plan.json
node generation/draft.mjs writer generation/gears/brief.json generation/gears/plan.json
node generation/draft.mjs build generation/gears/brief.json generation/gears/plan.json generation/gears/Scene.jsx artifacts
node --test generation/draft.test.mjs generation/gears/open.test.mjs
~~~

1. request 和 writer 只把两个阶段的公开请求打印出来；前者使用 [director.md](director.md) 和 [plan.mjs](plan.mjs) 的结构表单，并在 fieldGuide 与指令末尾列出五类引用字段的实际字典：known 对应 analysis.known，rules 只对应任务方 requirements，choices 对应 analysis.choices，techniques 对应 style.techniques，channels 只对应 motion.tracks/links。无机器规则时 rules 必须留空；动作、人物、道具和声音名称写在 action 或 choices。后者附上完整已审计划和 [writer.md](writer.md)；state 只含 motion 声明的数值通道。素材字段是清单，不表示模型看过素材；是否可用需单独复核。无法补全可返回仅含 missing 数组的对象，阻止下一步。plan 对五类引用一次性检查未声明、未使用和非法 ID，以 C2V_REFERENCE 返回 problems（field、kind、id）；重复声明与声明字段本身不合法仍按表单或输入错误拒绝。plan 不校验语义，原文引用存在不代表需求充分。
2. build 接收保存的计划和 JSX。所在目录相对 brief 解析 public/ 素材，交付画幅与总帧数须确定。每次创建独立目录 OUT，保留初稿和计划摘要；有机器规则沿用既有作者准入，无规则则 ungraded，不伪造 task/contract。已有验证端只读接入，不把按片定制的指针读数作为通用校验。若需更改初稿，另建版本。
3. 渲染可信示例前指定 C2V_CHROME 和 C2V_FFPROBE（或使用项目支持的默认路径），保证本机字体和运行库可用。替换下列 OUT 与 MP4 为实路径；工程需能解析已有 node_modules。仅已准入的工程可运行 project；render 只做初稿编码与文件规格，不运行修复。observe 只适用本示例的画幅、颜色和时间点，观察器不读生成程序。

~~~sh
node bin/c2v.mjs project OUT/contract.json OUT/project/project.json
node generation/render.mjs OUT
node generation/gears/observe.mjs MP4
~~~

**输出边界。** 工程输入是可信原生源码，不是隔离执行环境。现有验证器只看声明支持的对象、时段和边界。数值图只负责标量传播，固定参照时刻，不做通用物理求解。示例把起始静止段和两次定格处的角度目标交给独立的成片读数脚本；实际只测第 24、84、155 帧。样例预期不作为新任务标签。
