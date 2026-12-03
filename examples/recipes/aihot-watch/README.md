# AIHOT 每日资讯

每天早上 8:30 取一次 [AIHOT](https://aihot.news) 的精选 AI 资讯，由一个 Agent 自己取数、整理成简报、推送到你的通道。一条规则、一个 Agent，没有新内容的那天什么都不发。

## AIHOT 是什么

AIHOT 是一个中文 AI 资讯站，聚合模型发布、产品动态、行业新闻、论文、教程和观点，另有热点事件的时间线，以及日报、周报、月报。它提供匿名只读的 JSON 接口（不需要 API Key），接口说明在 [openapi-v1.json](https://aihot.news/openapi-v1.json)，给 Agent 看的使用说明在 [/api/v1/agent](https://aihot.news/api/v1/agent)。

匿名访问不等于任何用途都可以。个人非商业、公益非商业和组织内部使用免费；对外商业产品、收费服务、客户交付、代理接口、公开镜像或批量再分发要先取得 AIHOT 书面授权，完整条款见 [aihot.news/terms](https://aihot.news/terms)。

## 怎么启用

1. 把本目录复制到 `~/.agent-autoloop/work/aihot-watch/`。
2. 把 `SKILL.md` 放到 `~/.codex/skills/aihot-brief/`；Claude Code 放到 `~/.claude/skills/aihot-brief/`。
3. 合并 `rules.json` 的 `agents` 和 `rules`，把 `worker` 改成接单电脑。时区用 `Asia/Shanghai`。
4. 想推到飞书、QQ 这类通道，给规则加 `channels`；不加就走默认通道。
5. 运行 `agent-autoloop check`。先在本目录手动跑一次 `node collect.ts --state-dir .`，确认能连上 AIHOT、输出里有 `events`，再启用规则。
6. 权限：`edit`。Agent 要往 `briefs/` 写简报，取数脚本在同一轮里由它运行。脚本的联网请求要能从 Agent 的沙箱里出去；沙箱拦了网络的机器上，这一轮会以「没跑成」收尾，不会静默。

## 一轮怎么走

Agent 先运行 `collect.ts`，拿到今天还没推过的条目；有就按主题写当日简报并发一张告知卡片，正文就是资讯本身；没有就报「没事可做」。

`collect.ts` 照 AIHOT 的要求发请求：必须带 `Accept-Encoding`（否则 406），带 `If-None-Match` 时内容没变回 304；同一 IP 每小时 150 次、每分钟约 60 次的限额，碰到 429 或 503 就以失败退出，让中台几分钟后重派，不在一次里重试。一天最多读 3 页，远低于限额。

## 推过没有，怎么记

状态文件 `aihot-state.json` 里两样东西：上次的 ETag，和最近推过的条目 id。规则是：一条资讯在它出现的那天怎么重跑都会再给一次，从第二天起才算推过。这样某一轮在模型那边失败了，中台重派时还能拿到同一批，不会因为第一次已经记过就变成「没事可做」。今天还有没推完的条目时，脚本不带 ETag、完整取一次，一天最多多一个请求。

## 想接别的 AIHOT 数据

同一套做法可以读热点（`/api/v1/hot-topics`）、日报（`/api/v1/dailies/latest`）或额度重置监控（`/api/v1/codex-resets/recent`）。复制一份 `collect.ts`，改请求路径和 `toEvent` 的字段映射，用不同的规则名，避免和每日资讯混在一起。
