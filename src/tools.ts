import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { setCharlesThrottling, THROTTLE_PRESETS } from "./client.js";
import { calcEntropy, getHitLocations, simplifyEntry } from "./process.js";
import {
	authorizeKeyword,
	dataHint,
	findEntry,
	getCache,
	harvestData,
	isKeywordAuthed,
	listCheckpoints,
	loadCheckpoint,
	loadRecording,
} from "./store.js";

function ok(data: unknown) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
		details: data as Record<string, unknown>,
	};
}

function top(
	d: Map<string, number>,
	n = 10,
): Array<{ key: string; count: number }> {
	return [...d.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, n)
		.map(([key, count]) => ({ key, count }));
}

/** Register all Charles analysis tools on the extension API. */
export function registerCharlesTools(pi: ExtensionAPI): void {
	// ── harvest ──────────────────────────────────────────────
	pi.registerTool({
		name: "harvest_data",
		label: "Harvest Data",
		description:
			"从 Charles 同步增量流量，并在时间线上创建一个新 checkpoint。" +
			" fresh_start=false（默认）取上次 harvest 之后的新条目；" +
			" fresh_start=true 插入重置点，之后只看新流量。" +
			" 每次调用会清空 Charles session 并重启录制。",
		promptSnippet: "从 Charles 增量收割流量并创建 checkpoint",
		promptGuidelines: [
			"分析 Charles 抓包前先调用 harvest_data() 同步流量。",
			"切换分析目标前用 harvest_data(fresh_start=true) 重置窗口。",
		],
		parameters: Type.Object({
			fresh_start: Type.Optional(
				Type.Boolean({
					description: "true = 插入重置点，不加载条目；默认 false",
				}),
			),
		}),
		async execute(_id, params) {
			return ok(await harvestData(params.fresh_start ?? false));
		},
	});

	// ── timeline ─────────────────────────────────────────────
	pi.registerTool({
		name: "list_checkpoints",
		label: "List Checkpoints",
		description:
			"列出所有 checkpoint，展示完整的收割时间线。" +
			" 当前正在查看的 checkpoint 由 current_checkpoint_id 标注。",
		promptSnippet: "查看 Charles 收割时间线",
		parameters: Type.Object({}),
		async execute() {
			return ok(listCheckpoints());
		},
	});

	pi.registerTool({
		name: "load_checkpoint",
		label: "Load Checkpoint",
		description:
			"将可见窗口切换到指定 checkpoint，所有过滤工具随即在该时间窗口内工作。" +
			" 只读回溯，不修改 ARCHIVE。调用 harvest_data() 可切回最新增量。",
		promptSnippet: "切换到历史 checkpoint 时间窗口",
		parameters: Type.Object({
			checkpoint_id: Type.Number({
				description: "来自 list_checkpoints 的 id 字段",
			}),
		}),
		async execute(_id, params) {
			return ok(loadCheckpoint(params.checkpoint_id));
		},
	});

	pi.registerTool({
		name: "load_recording",
		label: "Load Recording",
		description:
			"加载本地 .chlsj 历史录包到 ARCHIVE，创建 checkpoint 并切换到该窗口。" +
			" 录包条目用 rec:文件名:id 命名空间，不与 live id 冲突。",
		promptSnippet: "加载本地 .chlsj 录包进行分析",
		parameters: Type.Object({
			file_path: Type.String({
				description: ".chlsj 文件的绝对或相对路径",
			}),
		}),
		async execute(_id, params) {
			return ok(await loadRecording(params.file_path));
		},
	});

	// ── overview ─────────────────────────────────────────────
	pi.registerTool({
		name: "summarize_traffic",
		label: "Summarize Traffic",
		description:
			"对当前 checkpoint 的流量做全局统计（top hosts/paths、状态码/方法分布）。" +
			" 不拉取 body，帮助快速定向。",
		promptSnippet: "统计当前流量分布（host/path/status/method）",
		parameters: Type.Object({}),
		async execute() {
			const hint = dataHint();
			if (hint) return ok({ warn: hint, total: 0 });

			const data = getCache().data;
			const hostCount = new Map<string, number>();
			const pathCount = new Map<string, number>();
			const statusCount = new Map<string, number>();
			const methodCount = new Map<string, number>();

			for (const e of data) {
				const host = e.host || "unknown";
				const path = e.path || "/";
				const method = e.method || "unknown";
				const status = String(e.response?.status ?? "unknown");
				const parts = path.split("/").filter(Boolean);
				const pathKey = parts.length ? "/" + parts.slice(0, 2).join("/") : "/";

				hostCount.set(host, (hostCount.get(host) ?? 0) + 1);
				pathCount.set(pathKey, (pathCount.get(pathKey) ?? 0) + 1);
				statusCount.set(status, (statusCount.get(status) ?? 0) + 1);
				methodCount.set(method, (methodCount.get(method) ?? 0) + 1);
			}

			return ok({
				checkpoint_id: getCache().checkpoint_id,
				total: data.length,
				top_hosts: top(hostCount),
				top_paths: top(pathCount),
				status_dist: top(statusCount),
				method_dist: top(methodCount),
			});
		},
	});

	// ── filters ──────────────────────────────────────────────
	pi.registerTool({
		name: "check_keyword_exists",
		label: "Check Keyword Exists",
		description:
			"【互锁-1】探测关键词在当前 checkpoint 的哪些条目中出现。" +
			" 只返回 id + 命中位置的轻量索引，不返回 body。" +
			" 调用后 filter_by_keyword 对该关键词的批量限制解除（5 分钟内有效）。",
		promptSnippet: "探测关键词出现位置（解锁 filter_by_keyword）",
		parameters: Type.Object({
			keyword: Type.String({ description: "要探测的关键词" }),
		}),
		async execute(_id, params) {
			const hint = dataHint();
			if (hint) return ok({ warn: hint, total: 0, matches: [] });

			const matches = [];
			for (const e of getCache().data) {
				const hits = getHitLocations(e, params.keyword);
				if (hits.length) {
					matches.push({ id: e.id, path: e.path, hit_at: hits });
				}
			}
			authorizeKeyword(params.keyword);
			return ok({ total: matches.length, matches: matches.slice(0, 50) });
		},
	});

	pi.registerTool({
		name: "filter_by_keyword",
		label: "Filter By Keyword",
		description:
			"【互锁-2】返回含关键词的条目精简视图（含 body 预览）。" +
			" 匹配数 > 30 时须先调用 check_keyword_exists 解锁。" +
			" limit 默认 10，上限 50，返回最近 N 条。",
		promptSnippet: "按关键词过滤流量条目",
		parameters: Type.Object({
			keyword: Type.String({ description: "搜索关键词" }),
			limit: Type.Optional(
				Type.Number({ description: "返回条数，默认 10，上限 50" }),
			),
		}),
		async execute(_id, params) {
			const hint = dataHint();
			if (hint) return ok({ warn: hint, results: [], total_matched: 0 });

			const k = params.keyword.toLowerCase();
			const authed = isKeywordAuthed(k);
			const filtered = getCache()
				.data.filter((e) => JSON.stringify(e).toLowerCase().includes(k))
				.map((e) => simplifyEntry(e));

			if (filtered.length > 30 && !authed) {
				return ok({
					error: "PRE_CHECK_REQUIRED",
					message: `匹配 ${filtered.length} 条，请先调用 check_keyword_exists('${params.keyword}') 后再试。`,
				});
			}

			const limit = Math.min(params.limit ?? 10, 50);
			return ok({
				results: filtered.slice(-limit),
				total_matched: filtered.length,
				returned: Math.min(filtered.length, limit),
			});
		},
	});

	pi.registerTool({
		name: "filter_by_path",
		label: "Filter By Path",
		description:
			"按 URL 路径关键词过滤，返回精简视图。" +
			" 适合快速定位业务接口，例如 '/api/sign'、'/login'。",
		promptSnippet: "按 URL 路径过滤流量",
		parameters: Type.Object({
			path_keyword: Type.String({ description: "路径关键词" }),
			limit: Type.Optional(
				Type.Number({ description: "返回条数，默认 15，上限 50" }),
			),
		}),
		async execute(_id, params) {
			const hint = dataHint();
			if (hint) return ok({ warn: hint, results: [], total_matched: 0 });

			const k = params.path_keyword.toLowerCase();
			const results = getCache()
				.data.filter((e) => (e.path ?? "").toLowerCase().includes(k))
				.map((e) => simplifyEntry(e));
			const limit = Math.min(params.limit ?? 15, 50);
			return ok({
				results: results.slice(-limit),
				total_matched: results.length,
				returned: Math.min(results.length, limit),
			});
		},
	});

	pi.registerTool({
		name: "filter_by_host",
		label: "Filter By Host",
		description:
			"按 host 字段过滤，返回精简视图。只匹配顶层 host，不会误命中 body/headers。" +
			" 支持部分匹配，例如 'example.com' 可匹配所有子域名。",
		promptSnippet: "按域名过滤流量",
		parameters: Type.Object({
			host_keyword: Type.String({ description: "域名关键词" }),
			limit: Type.Optional(
				Type.Number({ description: "返回条数，默认 15，上限 50" }),
			),
		}),
		async execute(_id, params) {
			const hint = dataHint();
			if (hint) return ok({ warn: hint, results: [], total_matched: 0 });

			const k = params.host_keyword.toLowerCase();
			const results = getCache()
				.data.filter((e) => (e.host ?? "").toLowerCase().includes(k))
				.map((e) => simplifyEntry(e));
			const limit = Math.min(params.limit ?? 15, 50);
			return ok({
				results: results.slice(-limit),
				total_matched: results.length,
				returned: Math.min(results.length, limit),
			});
		},
	});

	pi.registerTool({
		name: "filter_by_status",
		label: "Filter By Status",
		description:
			"按 HTTP 状态码过滤，返回精简视图。适合排查 403/500 等异常请求。",
		promptSnippet: "按 HTTP 状态码过滤流量",
		parameters: Type.Object({
			status_code: Type.Number({ description: "HTTP 状态码，例如 403" }),
			limit: Type.Optional(
				Type.Number({ description: "返回条数，默认 15，上限 50" }),
			),
		}),
		async execute(_id, params) {
			const hint = dataHint();
			if (hint) return ok({ warn: hint, results: [], total_matched: 0 });

			const results = getCache()
				.data.filter((e) => e.response?.status === params.status_code)
				.map((e) => simplifyEntry(e));
			const limit = Math.min(params.limit ?? 15, 50);
			return ok({
				results: results.slice(-limit),
				total_matched: results.length,
				returned: Math.min(results.length, limit),
			});
		},
	});

	pi.registerTool({
		name: "filter_by_method",
		label: "Filter By Method",
		description:
			"按 HTTP 方法过滤（GET / POST / PUT / DELETE 等），大小写不敏感。",
		promptSnippet: "按 HTTP 方法过滤流量",
		parameters: Type.Object({
			method: Type.String({ description: "HTTP 方法，例如 POST" }),
			limit: Type.Optional(
				Type.Number({ description: "返回条数，默认 15，上限 50" }),
			),
		}),
		async execute(_id, params) {
			const hint = dataHint();
			if (hint) return ok({ warn: hint, results: [], total_matched: 0 });

			const m = params.method.toUpperCase();
			const results = getCache()
				.data.filter((e) => (e.method ?? "").toUpperCase() === m)
				.map((e) => simplifyEntry(e));
			const limit = Math.min(params.limit ?? 15, 50);
			return ok({
				results: results.slice(-limit),
				total_matched: results.length,
				returned: Math.min(results.length, limit),
			});
		},
	});

	// ── deep analysis ────────────────────────────────────────
	pi.registerTool({
		name: "filter_by_encryption",
		label: "Filter By Encryption",
		description:
			"扫描当前 checkpoint，找出 body 疑似加密/压缩/编码的请求。" +
			" 按 max(req_entropy, res_entropy) 降序。threshold 默认 3.9：" +
			" 纯文本 JSON 通常 2.5~3.5，Base64 约 4.0~5.0，加密 > 5.0。",
		promptSnippet: "按香农熵找出疑似加密的 body",
		parameters: Type.Object({
			threshold: Type.Optional(
				Type.Number({ description: "熵阈值，默认 3.9" }),
			),
			limit: Type.Optional(
				Type.Number({ description: "返回条数，默认 20，上限 100" }),
			),
		}),
		async execute(_id, params) {
			const hint = dataHint();
			if (hint) return ok({ warn: hint, results: [], total_matched: 0 });

			const threshold = params.threshold ?? 3.9;
			const hits: Array<{
				ent: number;
				row: ReturnType<typeof simplifyEntry>;
			}> = [];

			for (const e of getCache().data) {
				const reqTxt = e.request?.body?.text ?? "";
				const resTxt = e.response?.body?.text ?? "";
				const reqEnt = calcEntropy(reqTxt);
				const resEnt = calcEntropy(resTxt);
				const maxEnt = Math.max(reqEnt, resEnt);
				if (maxEnt > threshold) {
					const row = simplifyEntry(e);
					row.req_entropy = Math.round(reqEnt * 100) / 100;
					row.res_entropy = Math.round(resEnt * 100) / 100;
					row.req_body_len = reqTxt.length;
					row.res_body_len = resTxt.length;
					hits.push({ ent: maxEnt, row });
				}
			}

			hits.sort((a, b) => b.ent - a.ent);
			const results = hits.map((h) => h.row);
			const limit = Math.min(params.limit ?? 20, 100);
			return ok({
				results: results.slice(0, limit),
				total_matched: results.length,
				returned: Math.min(results.length, limit),
				threshold,
			});
		},
	});

	pi.registerTool({
		name: "get_raw_data",
		label: "Get Raw Data",
		description:
			"获取指定条目的完整原始数据（headers、body、timing 等全部字段）。" +
			" 优先在当前 checkpoint 查找，找不到时从 ARCHIVE 全局搜索。",
		promptSnippet: "获取流量条目的完整原始数据",
		parameters: Type.Object({
			entry_id: Type.String({
				description: "条目 id（live 数字 id 或 rec:file:id）",
			}),
		}),
		async execute(_id, params) {
			const entry = findEntry(params.entry_id);
			if (!entry) {
				return ok({ error: "NOT_FOUND", entry_id: params.entry_id });
			}
			return ok({ entry });
		},
	});

	// ── environment ──────────────────────────────────────────
	pi.registerTool({
		name: "set_throttling",
		label: "Set Throttling",
		description:
			"切换 Charles 网络带宽限制。" +
			" preset 为预设名称 → 开启弱网；preset 为 null/省略 → 关闭。" +
			` 可用预设: ${THROTTLE_PRESETS.join(" | ")}。` +
			" 会话退出时自动关闭弱网。",
		promptSnippet: "开启或关闭 Charles 弱网模拟",
		parameters: Type.Object({
			preset: Type.Optional(
				Type.Union([Type.String(), Type.Null()], {
					description: "弱网预设名称，null/省略 = 关闭",
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const preset = params.preset ?? null;
			const result = await setCharlesThrottling(preset);
			if (result.message) {
				ctx.ui.notify(result.message, result.success ? "info" : "error");
			}
			return ok({
				action: preset ? "activate" : "deactivate",
				preset,
				success: result.success,
				message: result.message,
			});
		},
	});
}
