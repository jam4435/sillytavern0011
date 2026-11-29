# 数据来源说明

## teams.json → teams.ts
NBA 2K16 (2015-16 赛季) 30 支球队。overall 为球队总评：数值依据 NBA 2K16 首发名单的球队实力排名（SAS/CLE/GSW 居前，PHI 垫底）结合 2K16 时代评分尺度推定，非逐队核实的游戏内原始数值。colors 为该时期球队官方主/副色。

## players.json → players.ts
NBA 2K16（2015-16赛季揭幕阵容，373名球员）。球员能力（41项真实2K16游戏属性 + 保留原 `potential` + 推导 `composure`）、真实体重（`weightKg`）以及由84项真实2K16倾向映射而成的 `tendencies`，均合并自 NBA 2K16 官方/MyTEAM 归档数据（`jpallen2828/nba-2k16-myteam-viewer` 的 `cards.json`：365人匹配 `Current` 开季名单，7人匹配 `Dynamic Ratings`，1人匹配历史卡）。`overall` 沿用 NBA 2K16 揭幕战 PlayNow 尺度（避免 MyTEAM 卡片分级压低角色球员总评影响轮换），原有的19项 `attrs` 仍保留作为向后兼容回退；运行时由 `engine/playerAdapter.ts` 优先读取真实 `ratings` / `weightKg` / `tendencies`。阵容、号码与身高按2015年10月赛季初数据整理。


## calibration/rotationBenchmarks2015_16.ts
2015-16 历史轮换分钟只作为**测试答案**保留。生产运行时不会导入该文件，也不会把 Curry/LeBron 等真实历史分钟作为赛前输入。校准测试使用当季阵容和能力数据跑纯模拟 RotationPlan，再把输出分钟与历史基准比较，以判断算法是否大致像真实 NBA。


## calibration/teamStyleBenchmarks2015_16.ts
2015-16 GSW/HOU/SAS/MEM 等球队的粗粒度进攻体系、节奏、防守和篮板风格只作为**校准参照**。生产运行时不会读取这些标签；`TeamStyleEngine` 先根据当前 roster 纯模拟本场战术，再由测试比较“精确命中”和“是否落在第一梯队”。历史标签本身较粗，因此不以逐队100%复刻为目标。


## calibration/ageBenchmarks2015_16.ts
2015-16 开季附近的真实年龄只作为**年龄估算器校准答案**。生产运行时不会读取这张表；`lifecycle.ts` 仅根据球员当前 overall、potential、speed、stamina 等种子信息估算初始年龄，再按赛季序号确定性推进成长、衰退与退役。当前代表球员年龄估算 MAE 约 0.67 岁。
