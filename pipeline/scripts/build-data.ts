import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseUnifiedCsv, parseSalaryHistoryCsv, parsePerformanceHistoryCsv } from "./lib/csv";
import { isProfitBasisMismatched, latestRowsByCode } from "./lib/profitBasis";
import { parseCsv } from "../worklife/csv";
import { encodeRow, StringPool, type WorklifeRow } from "../worklife/json";
import { checkStageDocs, readLedger, selectUniverse, type Ledger } from "./lib/ledger";
import { toAnalysisRecord, type AnalysisRecord } from "./lib/analysis";
import { filingRef, type FilingRef } from "./lib/filing";
import { toPayPolicyRecord, type PayPolicyRecord, type PayPolicyRow } from "./lib/payPolicy";
import { HISTORY_SPAN, coveringYears, indexInWindow, windowEnds } from "./lib/historyWindow";
import { THRESHOLDS } from "./lib/thresholds";
import { estimateSalary } from "../../web/features/ranking/lib/salary";
import { ranks, representativeValue } from "../../web/features/company/lib/radar";
import { curveValuesInYen } from "../../web/features/ranking/lib/curve";
import { TARGET_AGES } from "../../web/features/ranking/types";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/**
 * 社数が前回のビルドからこの割合を超えて減ったら落とす（refresh の D0・#870）。
 * **社数そのものは固定しない**——毎日の更新（`docs/refresh/spec.md`）では、新しく載る会社・
 * 提出が途切れて外れる会社で社数が日ごとに動く。以前は 2,961 で決め打ちしており、1社
 * 動いただけで落ちた。**見たいのは取得の失敗で会社が静かに消えること**なので、減り方だけを
 * 見る（EDINET は流量制限に HTTP 200 で応え、書類一覧が取れないまま0件として扱われて会社が
 * 消えたことがある。`pipeline/salary/edinet.py`）。増えるほうは見ない。
 */
export const MAX_COUNT_DROP_RATIO = THRESHOLDS.build.maxCountDropRatio;
const COMPANIES_JSON_GZIP_LIMIT_BYTES = 100 * 1024;
// 2,961社 × 10年の平均年収・平均年齢・在籍年数と、在籍年数の業種の中央値。**T3（#827）で
// 平均年齢を足して gzip 99.6 → 143.1KB になり、上限を 150KB から 180KB に上げた。T4（#835）で
// 在籍年数を足して 187.0KB になり、224KB に上げた。** 150KB は Next.js の頃に Worker バンドルへ
// 同梱されていた時代の予算で、F1（ADR-0014）以降は `/company/[id]` をビルド時に生成するときに
// 読まれるだけ（クライアントにも Worker バンドルにも入らない）。上限は他のデータと同じく
// 気づくための線として、実測の 1.2 倍に置く。
const HISTORY_JSON_GZIP_LIMIT_BYTES = 224 * 1024;
// 実測 186.2KB（E5 で母集団に追随させた後・2,369社ぶん。注釈・説明 1,057社を同梱）。
// **切り出しの発動条件は Worker バンドルが 3MiB に近づいたときで、このファイル単体の
// 大きさではない**（`docs/worklife/overview.md`）——実測でバンドルは gzip 2.089MB
// （66.4%）で、余裕が1MB以上ある。上限は気づくための線として 220KB に置く。
const WORKLIFE_JSON_GZIP_LIMIT_BYTES = 220 * 1024;
// 実測 8.6KB（1,867社ぶんの整数1本と業種33件の中央値だけ）。数値の配列2本しか
// 持たないので、桁が変わったら中身が変わったということ。上限は 32KB に置く。
const PERFORMANCE_JSON_GZIP_LIMIT_BYTES = 32 * 1024;
/** 稼ぐ力の中央値を採る期間（`docs/performance/spec.md` 1.2）。 */
const PERFORMANCE_YEARS = 5;
// 実測 12.3KB（1,867社 × 4軸のパーセンタイルと値）。上限は 48KB。
const RADAR_JSON_GZIP_LIMIT_BYTES = 48 * 1024;
// 2,961社 × 10年 × 3本（稼ぐ力・経常利益・従業員数）。**E6（#182）で母集団に
// 追随させて gzip 187.0 → 289.5KB になったので、上限を 256KB から 384KB に上げた**
// ——社数が1.59倍になったぶんそのままで、1社あたりは変わっていない。
// **上限を超えたときに何を切り出すかは、Worker バンドルが 3MiB に近づいたかで
// 決める**（`worklife.json` と同じ扱い）。E6 の実測でバンドルは gzip 2.17MB（68.9%）。
const PROFIT_HISTORY_JSON_GZIP_LIMIT_BYTES = 384 * 1024;
// 2,783社ぶんの説明文（C6・#160）。実測 gzip 261.8KB。**上限は気づくための線**で、
// `worklife.json` と同じく実測の 1.2 倍に置く。**このファイルはクライアントへ送らない**
// （`/company/[id]` がビルド時に1社ぶんを抜くだけ・AC-23）ので、効くのは Worker
// バンドルへの同梱ぶんだけになる。
const SUMMARIES_JSON_GZIP_LIMIT_BYTES = 320 * 1024;
// 2,961社ぶんの有報の要約と AI 分析（C9・#241、表示は C10・#242）。**上限は気づくための線**で、
// 実測 gzip 2,150KB（raw は要約・一言・本文で1社あたり約2.4KB）の 1.2 倍に置く。
// **クライアントへは送らない**——`/company/[id]` がビルド時に1社ぶんを抜いて静的な
// HTML にするだけ（AC-30）。`summaries.json` と同じく Worker バンドルにも入らない。
const ANALYSES_JSON_GZIP_LIMIT_BYTES = 2600 * 1024;
// 2,961社ぶんの書類 ID（C13・#814）。実測 gzip 16.6KB。**上限は気づくための線**で、
// 実測の 1.2 倍に置く。**クライアントへは送らない**——`/company/[id]` がビルド時に
// 1社ぶんを抜くだけ。
const FILINGS_JSON_GZIP_LIMIT_BYTES = 20 * 1024;
// 給与の決定方針の原文（C19・#852）。1,862社で gzip 582.2KB（raw 2.57MB）、2,226社で 700.7KB
// （2026-12-29・毎日の更新で本文のある社数が増えて、最初の上限 700KB に届いた）。**上限は気づくための線**で、
// `summaries.json`・`analyses.json` と同じく `/company/[id]` のビルド時に読まれて HTML になるだけ
// （`/` からは読まない・Worker バンドルにも入らない）。1社あたり約 0.31KB なので、**掲載3,001社の
// 全部に本文があっても約 945KB。その 1.2 倍に置く。** 社数が増えるたびに日次の更新が落ちないように、
// 実測の 1.2 倍ではなく**全社に本文があった場合**の 1.2 倍にした。
const PAY_POLICIES_JSON_GZIP_LIMIT_BYTES = 1150 * 1024;
const AGE_POINTS = [22, 27, 32, 37, 42, 47, 52, 57, 62, 67];

/** 決算期の幅の上限（か月）。`fiscalPeriodRange` のガード。値は `refresh/thresholds.json` */
const MAX_PERIOD_RANGE_MONTHS = THRESHOLDS.build.maxPeriodRangeMonths;

/**
 * 掲載データの決算期の**幅**（`YYYY-MM` の最古と最新）を CSV の `period_end` から
 * 導く（E1・`docs/expansion/spec.md` 1.4、S3・`docs/site-chrome/spec.md` 5.）。
 *
 * **最頻の1つを代表として採るのはやめた。** 母集団を直近12か月に広げると
 * （ADR-0011）3月期は 63.5% まで下がり、**「過半に届かなければ落とす」という
 * 旧ガードは通ってしまう**——1,081社の決算期が違うまま「2026年3月期」と名乗る
 * ことになる。**落ちないほうが危ない。**
 *
 * **直書きしない理由は社数（`meta.count`）と同じ。** 画面と title・description の
 * 何箇所にも書くものなので、手で書くと年1回のデータ更新でそこだけ古い年が残る。
 */
export function fiscalPeriodRange(rows: { periodEnd: string }[]): {
  from: string;
  to: string;
} {
  if (rows.length === 0) {
    throw new Error("決算期を導く行がありません");
  }
  let from = "";
  let to = "";
  for (const row of rows) {
    const period = row.periodEnd.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(period)) {
      throw new Error(`period_end が YYYY-MM-DD の形でありません: ${row.periodEnd}`);
    }
    if (from === "" || period < from) from = period;
    if (to === "" || period > to) to = period;
  }

  // **代表の過半チェックを外したぶん、幅そのものをガードにする。** 母集団は「最後の有報から
  // 24か月たっていない会社」（ADR-0018）なので、最古の決算期は基準日から「24か月＋期末から
  // 提出までの間」より前には来ない。提出の期限は期末から3か月で、大きく遅れた会社を見込んでも
  // 12か月で足りる——**36か月を超えるのは取得側の異常**で、黙って通すと何年も前の数字が
  // 同じ表に並ぶ。普段の幅は12〜15か月（拡大後の実測が 2025-03〜2026-05 = 15か月）。
  //
  // 以前の線は24か月だった（母集団が「直近12か月に有報を出した会社」だった頃。ADR-0011）。
  // 猶予中の会社が混ざると超えうるので引き直した（ADR-0018「結果」・refresh の D2）。
  const months = monthsBetween(from, to);
  if (months > MAX_PERIOD_RANGE_MONTHS) {
    throw new Error(
      `決算期の幅が広すぎます（${from} 〜 ${to} = ${months}か月）。` +
        `母集団の出入り（docs/adr/0018-universe-entry-exit.md）と取得の窓を確認すること。`
    );
  }
  return { from, to };
}

/** `YYYY-MM` 同士の月数の差。 */
function monthsBetween(from: string, to: string): number {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  return (ty - fy) * 12 + (tm - fm);
}

/**
 * `companies.json` の版（refresh の D2・#872）。**中身から決める**——`version` と `generatedAt` を
 * 除いた `companies.json` の SHA-256 の先頭12桁。
 *
 * 版は、キャッシュに残った古い HTML が新しい `companies.json` を引いたときに、クライアントが
 * 引き継ぎをやめるための突き合わせに使う（E0・ADR-0013・`web/features/ranking/lib/dataset.ts`）。
 * 以前は `"2026-06"`（提出期）の直書きで、年1回の更新ならそれで足りた。**毎日データが動くと、
 * 行の並びが変わっても版が同じまま**になり、別の会社の順位やロゴを出す組み合わせを見逃す。
 * `generatedAt` にしないのは、同じ入力から作り直しても版が変わってしまうため。
 */
export function datasetVersion(content: unknown): string {
  return createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 12);
}

/**
 * 母集団の内訳（`pipeline/data/universe.json`。E2・`docs/expansion/spec.md` 1.3）。
 * **CSV の行からは出せないものだけ**を持つ——取得の窓と、掲載条件の線。
 * 書くのは `pipeline/salary/unified.py` の `save_universe`（全件の組み直し）と、
 * 窓を進める `pipeline/refresh/update_numbers.py`（毎日の差分更新）。
 *
 * **掲載条件で落とした社数（`excludedByEmployees`）は読まない。** 全件の組み直しの時点の数で、
 * 差分更新では動かない（落ちた会社の一覧を持っていない）。`/about` に出していたが、
 * 動かない数を出し続けるより外すほうを採った（2026-09-29・運営者の判断）。
 */
interface Universe {
  filingWindow: { from: string; to: string };
  minEmployees: number;
}

function readUniverse(): Universe {
  const raw = JSON.parse(readFileSync(resolve(ROOT, "data/universe.json"), "utf-8"));
  const { filingWindow, minEmployees } = raw ?? {};
  if (
    typeof filingWindow?.from !== "string" ||
    typeof filingWindow?.to !== "string" ||
    typeof minEmployees !== "number"
  ) {
    throw new Error(
      "pipeline/data/universe.json の形が想定と違います。" +
        "pipeline/salary/unified.py を回して作り直すこと。"
    );
  }
  return { filingWindow, minEmployees };
}

/**
 * 台帳の工程ごとの書類 ID が、各工程の成果物の書類 ID と一致するかを検める（refresh の D2）。
 * 台帳は成果物を写したもので、**食い違ったら片方だけ書いた回がある。** 見るのは同じ工程の
 * 中だけで、工程どうしのずれ（数字は新しい書類・文章は前の書類）は正しい状態として通す。
 */
function checkLedgerDocs(ledger: Ledger, rows: ReturnType<typeof parseUnifiedCsv>) {
  checkStageDocs(ledger, "numbers", new Map(rows.map((r) => [r.edinetCode, r.docId])));
  const sourceDocs = (file: string) => {
    const [header = [], ...lines] = parseCsv(readFileSync(resolve(ROOT, file), "utf-8"));
    const code = header.indexOf("edinet_code");
    const doc = header.indexOf("source_doc_id");
    if (code === -1 || doc === -1) {
      throw new Error(`${file} に edinet_code / source_doc_id の列がありません`);
    }
    return new Map(lines.filter((line) => line.length > 1).map((line) => [line[code], line[doc]]));
  };
  checkStageDocs(ledger, "description", sourceDocs("data/company_summary.csv"));
  checkStageDocs(ledger, "analysis", sourceDocs("data/company_analysis.csv"));
  const policies = JSON.parse(
    readFileSync(resolve(ROOT, "data/pay_policy.json"), "utf-8")
  ) as PayPolicyRow[];
  checkStageDocs(ledger, "payPolicy", new Map(policies.map((p) => [p.edinet_code, p.doc_id])));
}

/**
 * 前回のビルド（書き出し先にいまある `companies.json`）より社数が `MAX_COUNT_DROP_RATIO` を
 * 超えて減っていたら落とす。前回が無ければ見ない（初回と、テストが一時ディレクトリへ書くとき）。
 */
export function checkCountDrop(previousPath: string, count: number) {
  if (!existsSync(previousPath)) return;
  const previous: unknown = JSON.parse(readFileSync(previousPath, "utf-8"))?.meta?.count;
  if (typeof previous !== "number") return;
  if (count < previous * (1 - MAX_COUNT_DROP_RATIO)) {
    throw new Error(
      `社数が前回の${previous}社から${count}社に減りました（${MAX_COUNT_DROP_RATIO * 100}%を超える減少）。` +
        "取得の失敗を疑って止めます"
    );
  }
}

/**
 * `companies.rows` の1行。**業種と決算期は渡したプールの添字**——母集団（`companies.json`）と
 * ランキングの外の会社（`unranked.json`）はそれぞれ自分のプールを持つ。
 */
function companyRowOf(
  row: ReturnType<typeof parseUnifiedCsv>[number],
  id: string,
  industries: readonly string[],
  curveKeys: readonly string[],
  periods: readonly string[]
) {
  const curveIdx = curveKeys.indexOf(row.industry);
  if (curveIdx === -1) {
    throw new Error(
      `${row.name} の産業大分類 "${row.industry}" が annual_curves.json のキーにありません`
    );
  }
  return [
    id,
    row.name,
    industries.indexOf(row.tse33),
    curveIdx,
    row.avgAge,
    row.avgTenure,
    Math.round(row.avgSalary),
    Math.round(row.employeesNonConsolidated),
    row.badge === "本社のみ" ? 1 : 0,
    periods.indexOf(row.periodEnd.slice(0, 7)),
  ] as [string, string, number, number, number, number, number, number, 0 | 1, number];
}

export function buildData(outDir: string) {
  const csvText = readFileSync(resolve(ROOT, "data/ranking_unified.csv"), "utf-8");
  const allRows = parseUnifiedCsv(csvText);
  const universe = readUniverse();
  // **ID は台帳から引き、母集団は台帳の提出日で決める**（refresh の D2・ADR-0017・ADR-0018）。
  // 基準日は取得の窓の終わり（データを取った日）で、ビルドを回した日ではない。
  const ledger = readLedger();
  checkLedgerDocs(ledger, allRows);
  const {
    rows,
    ids: companyIds,
    unranked,
    unrankedIds,
    reasons: unrankedReasons,
  } = selectUniverse(allRows, ledger, universe.filingWindow.to, universe.minEmployees);
  checkCountDrop(resolve(outDir, "companies.json"), rows.length);

  const curvesRaw = JSON.parse(readFileSync(resolve(ROOT, "data/annual_curves.json"), "utf-8"));
  const annualIndustry: Record<string, number[]> = curvesRaw.ANNUAL_INDUSTRY;

  const industries = Array.from(new Set(rows.map((r) => r.tse33))).sort((a, b) =>
    a.localeCompare(b, "ja")
  );
  const curveKeys = Object.keys(annualIndustry);

  // **会社ごとの決算期は文字列プールの添字で持つ**（E1）。企業詳細は1社ぶんなので
  // 幅ではなく実際の決算期を出せる（`docs/expansion/spec.md` 1.4）。値の種類は
  // 現状2つ・拡大後14しかないので、`YYYY-MM` をそのまま並べず添字にする——
  // **実測でトップページの HTML が gzip +1,301 B**（そのまま並べると4倍以上）。
  const periods = Array.from(new Set(rows.map((r) => r.periodEnd.slice(0, 7)))).sort();

  const companyRows = rows.map((row, i) =>
    companyRowOf(row, companyIds[i], industries, curveKeys, periods)
  );

  /*
   * **ランキングの外の会社は、母集団とは別のファイル（`unranked.json`）に書く**（D9・#879・D11・#903）。
   * 最後の有報から24か月を過ぎた会社と、単体従業員の線を割った会社。ランキングにも順位・偏差値・
   * 母集団の統計にも入らないが、企業ページは残す（ADR-0018 とその 2026-09-30 の追記）。
   * 行の形は `companies.rows` と同じで、業種と決算期の添字は**このファイルの中のプール**を指す。
   * `companies.json` に混ぜないのは、トップページが全件を読むため（E0）と、全社を舐める計算
   * （順位・中央値・近傍）に紛れ込ませないため。
   */
  const unrankedIndustries = Array.from(new Set(unranked.map((r) => r.tse33))).sort((a, b) =>
    a.localeCompare(b, "ja")
  );
  const unrankedPeriods = Array.from(new Set(unranked.map((r) => r.periodEnd.slice(0, 7)))).sort();
  const unrankedCompanyRows = unranked.map((row, i) =>
    companyRowOf(row, unrankedIds[i], unrankedIndustries, curveKeys, unrankedPeriods)
  );
  // **企業ページのある会社**（母集団＋ランキングの外の会社）。会社ごとのデータ（推移・説明文・書類 等）は
  // こちらで作る。並びは母集団が先で、`companyRows` と同じ添字で始まる
  const pageRows = [...rows, ...unranked];
  const pageCompanyRows = [...companyRows, ...unrankedCompanyRows];

  const companiesMeta = {
    count: companyRows.length,
    // 掲載データの決算期の**幅**（E1・`docs/expansion/spec.md` 1.4）。web 側は
    // この2つの値から「2026年3月期〜4月期」を組み立てる（`web/lib/data/period.ts`）。
    fiscalPeriodRange: fiscalPeriodRange(rows),
    // 取得の窓と、掲載条件の従業員数の線（E2・`docs/expansion/spec.md` 1.3）。
    // **どちらも CSV の行からは出せない**——窓は行に残らず、線は行の値ではない。
    filingWindow: universe.filingWindow,
    excluded: {
      minEmployees: universe.minEmployees,
    },
  };
  const companiesBody = {
    industries,
    curveKeys,
    // 会社ごとの決算期（`YYYY-MM`・昇順）。`rows` の末尾がこの添字を持つ。
    periods,
    rows: companyRows,
  };
  const companies = {
    meta: {
      version: datasetVersion({ meta: companiesMeta, ...companiesBody }),
      ...companiesMeta,
      generatedAt: new Date().toISOString(),
    },
    ...companiesBody,
  };

  const curves = {
    agePoints: AGE_POINTS,
    curves: annualIndustry,
  };

  const stats = buildStats(companies, curves);
  const history = buildHistory(rows, companyRows, industries, {
    rows: unranked,
    companyRows: unrankedCompanyRows,
  });
  const [worklife, unrankedWorklife] = buildWorklife([companyRows, unrankedCompanyRows]);
  const performance = buildPerformance(rows, industries);
  const radar = buildRadar(rows, companyRows, performance);
  const profitHistory = buildProfitHistory(pageRows, pageCompanyRows, history.endById);
  const summaries = buildSummaries(pageRows, pageCompanyRows);
  const analyses = buildAnalyses(pageRows, pageCompanyRows);
  const filings = buildFilings(pageRows, pageCompanyRows);
  const payPolicies = buildPayPolicies(pageRows, pageCompanyRows);
  const unrankedData = {
    industries: unrankedIndustries,
    periods: unrankedPeriods,
    rows: unrankedCompanyRows,
    // ランキングの外にいる理由（`lapsed`・`belowLine`）。ページの断りを出し分ける
    reasonById: Object.fromEntries(unranked.map((_, i) => [unrankedIds[i], unrankedReasons[i]])),
    // 最後の有報の提出日（`YYYY-MM-DD`）。提出が途切れた会社の断りに出す
    filedById: Object.fromEntries(
      unranked.map((row, i) => [unrankedIds[i], ledger.get(row.edinetCode)!.filed])
    ),
    // 連結の従業員数。**単体より多い会社だけ**持つ——線を割った会社の断りで、ページの数字が
    // グループ全体の平均ではないことを人数で言う（持株会社に移った会社は単体が数十人になる）
    consolidatedById: Object.fromEntries(
      unranked.flatMap((row, i) =>
        row.employeesConsolidated !== null &&
        row.employeesConsolidated > row.employeesNonConsolidated
          ? [[unrankedIds[i], Math.round(row.employeesConsolidated)]]
          : []
      )
    ),
    // 働きやすさ（`worklife.json` と同じ形。行は `rows` と同じ並び）
    worklife: unrankedWorklife,
  };

  mkdirSync(outDir, { recursive: true });
  const companiesPath = resolve(outDir, "companies.json");
  const curvesPath = resolve(outDir, "curves.json");
  const statsPath = resolve(outDir, "stats.json");
  const historyPath = resolve(outDir, "history.json");
  const worklifePath = resolve(outDir, "worklife.json");
  const performancePath = resolve(outDir, "performance.json");
  const radarPath = resolve(outDir, "radar.json");
  const profitHistoryPath = resolve(outDir, "profit-history.json");
  const summariesPath = resolve(outDir, "summaries.json");
  const analysesPath = resolve(outDir, "analyses.json");
  const filingsPath = resolve(outDir, "filings.json");
  const payPoliciesPath = resolve(outDir, "pay-policies.json");
  const unrankedPath = resolve(outDir, "unranked.json");
  const companiesJson = JSON.stringify(companies);
  const historyJson = JSON.stringify(history);
  const worklifeJson = JSON.stringify(worklife);
  const performanceJson = JSON.stringify(performance);
  const radarJson = JSON.stringify(radar);
  const profitHistoryJson = JSON.stringify(profitHistory);
  const summariesJson = JSON.stringify(summaries);
  const analysesJson = JSON.stringify(analyses);
  const filingsJson = JSON.stringify(filings);
  const payPoliciesJson = JSON.stringify(payPolicies);
  writeFileSync(companiesPath, companiesJson);
  writeFileSync(curvesPath, JSON.stringify(curves));
  writeFileSync(statsPath, JSON.stringify(stats));
  writeFileSync(historyPath, historyJson);
  writeFileSync(worklifePath, worklifeJson);
  writeFileSync(performancePath, performanceJson);
  writeFileSync(radarPath, radarJson);
  writeFileSync(profitHistoryPath, profitHistoryJson);
  writeFileSync(summariesPath, summariesJson);
  writeFileSync(analysesPath, analysesJson);
  writeFileSync(filingsPath, filingsJson);
  writeFileSync(payPoliciesPath, payPoliciesJson);
  writeFileSync(unrankedPath, JSON.stringify(unrankedData));

  const gzipSize = gzipSync(companiesJson).length;
  if (gzipSize > COMPANIES_JSON_GZIP_LIMIT_BYTES) {
    throw new Error(
      `companies.json のgzipサイズが上限(${limitLabel(COMPANIES_JSON_GZIP_LIMIT_BYTES)})を超えています: ${(gzipSize / 1024).toFixed(1)}KB`
    );
  }

  const historyGzipSize = gzipSync(historyJson).length;
  if (historyGzipSize > HISTORY_JSON_GZIP_LIMIT_BYTES) {
    throw new Error(
      `history.json のgzipサイズが上限(${limitLabel(HISTORY_JSON_GZIP_LIMIT_BYTES)})を超えています: ${(historyGzipSize / 1024).toFixed(1)}KB`
    );
  }

  const worklifeGzipSize = gzipSync(worklifeJson).length;
  if (worklifeGzipSize > WORKLIFE_JSON_GZIP_LIMIT_BYTES) {
    throw new Error(
      `worklife.json のgzipサイズが上限(${limitLabel(WORKLIFE_JSON_GZIP_LIMIT_BYTES)})を超えています: ${(worklifeGzipSize / 1024).toFixed(1)}KB`
    );
  }

  const performanceGzipSize = gzipSync(performanceJson).length;
  if (performanceGzipSize > PERFORMANCE_JSON_GZIP_LIMIT_BYTES) {
    throw new Error(
      `performance.json のgzipサイズが上限(${limitLabel(PERFORMANCE_JSON_GZIP_LIMIT_BYTES)})を超えています: ${(performanceGzipSize / 1024).toFixed(1)}KB`
    );
  }

  const radarGzipSize = gzipSync(radarJson).length;
  if (radarGzipSize > RADAR_JSON_GZIP_LIMIT_BYTES) {
    throw new Error(
      `radar.json のgzipサイズが上限(${limitLabel(RADAR_JSON_GZIP_LIMIT_BYTES)})を超えています: ${(radarGzipSize / 1024).toFixed(1)}KB`
    );
  }

  const profitHistoryGzipSize = gzipSync(profitHistoryJson).length;
  if (profitHistoryGzipSize > PROFIT_HISTORY_JSON_GZIP_LIMIT_BYTES) {
    throw new Error(
      `profit-history.json のgzipサイズが上限(${limitLabel(PROFIT_HISTORY_JSON_GZIP_LIMIT_BYTES)})を超えています: ${(profitHistoryGzipSize / 1024).toFixed(1)}KB`
    );
  }

  const summariesGzipSize = gzipSync(summariesJson).length;
  if (summariesGzipSize > SUMMARIES_JSON_GZIP_LIMIT_BYTES) {
    throw new Error(
      `summaries.json のgzipサイズが上限(${limitLabel(SUMMARIES_JSON_GZIP_LIMIT_BYTES)})を超えています: ${(summariesGzipSize / 1024).toFixed(1)}KB`
    );
  }

  const analysesGzipSize = gzipSync(analysesJson).length;
  if (analysesGzipSize > ANALYSES_JSON_GZIP_LIMIT_BYTES) {
    throw new Error(
      `analyses.json のgzipサイズが上限(${limitLabel(ANALYSES_JSON_GZIP_LIMIT_BYTES)})を超えています: ${(analysesGzipSize / 1024).toFixed(1)}KB`
    );
  }

  const filingsGzipSize = gzipSync(filingsJson).length;
  if (filingsGzipSize > FILINGS_JSON_GZIP_LIMIT_BYTES) {
    throw new Error(
      `filings.json のgzipサイズが上限(${limitLabel(FILINGS_JSON_GZIP_LIMIT_BYTES)})を超えています: ${(filingsGzipSize / 1024).toFixed(1)}KB`
    );
  }

  const payPoliciesGzipSize = gzipSync(payPoliciesJson).length;
  if (payPoliciesGzipSize > PAY_POLICIES_JSON_GZIP_LIMIT_BYTES) {
    throw new Error(
      `pay-policies.json のgzipサイズが上限(${limitLabel(PAY_POLICIES_JSON_GZIP_LIMIT_BYTES)})を超えています: ${(payPoliciesGzipSize / 1024).toFixed(1)}KB`
    );
  }

  return {
    companiesPath,
    curvesPath,
    statsPath,
    historyPath,
    worklifePath,
    performancePath,
    radarPath,
    profitHistoryPath,
    summariesPath,
    analysesPath,
    filingsPath,
    payPoliciesPath,
    unrankedPath,
    companies,
    curves,
    stats,
    history,
    worklife,
    performance,
    radar,
    profitHistory,
    summaries,
    analyses,
    filings,
    payPolicies,
    gzipSize,
    historyGzipSize,
    worklifeGzipSize,
    performanceGzipSize,
    radarGzipSize,
    profitHistoryGzipSize,
    summariesGzipSize,
    analysesGzipSize,
    filingsGzipSize,
    payPoliciesGzipSize,
    unranked,
    unrankedReasons,
    unrankedData,
    textBehind: textBehindNumbers(ledger, rows),
  };
}

/**
 * 文章の工程が、数字より前の書類のままの社数（refresh の D3）。**ずれていること自体は正しい状態**
 * （spec 1.5）なのでビルドは落とさないが、文章の書き直し（D6）が追いついているかは毎回目に入る
 * ようにする。見るのは母集団の会社だけで、その工程をまだ回していない会社（空）は数えない。
 */
function textBehindNumbers(ledger: Ledger, rows: ReturnType<typeof parseUnifiedCsv>) {
  const count = { description: 0, analysis: 0, payPolicy: 0 };
  for (const row of rows) {
    const { docs } = ledger.get(row.edinetCode)!;
    for (const stage of ["description", "analysis", "payPolicy"] as const) {
      if (docs[stage] !== "" && docs[stage] !== docs.numbers) count[stage]++;
    }
  }
  return count;
}

/**
 * 稼ぐ力＝一人当たり経常利益（P0・`docs/performance/spec.md` 1.2・Issue #155）。
 *
 * ```
 * 稼ぐ力 ＝ 連結の経常利益（直近5期の中央値） ÷ 連結の従業員数
 * ```
 *
 * **連結で組む**（親 Issue #154 の決定）。単体だと分子が実質的に子会社からの配当に
 * なる会社が173社あり、**軸の上位が持株会社で埋まる**——そうなるとこの指標は
 * 稼ぐ力ではなく「本社に人を置いていないか」を測ることになり、「本社のみ」バッジと
 * 役割が重なる。連結なら持株会社が事業会社と同じ土俵に乗り、例外処理が1つも要らない。
 *
 * **中央値を採るのは1期の減損で順位が決まらないようにするため。**
 * **赤字は負のまま持つ**（59社。捨てると「データが無い」と区別できなくなる）。
 *
 * **このファイルが持つのは金額と業種中央値だけ。** レーダーの頂点をどこに打つかは
 * 表示側（P1）が決める——目盛りの決め方を変えてもデータを作り直さずに済む。
 *
 * **`/` は読まない。** 企業詳細ページだけが読む（Issue #22）。
 */
function buildPerformance(rows: ReturnType<typeof parseUnifiedCsv>, industries: string[]) {
  const csvPath = resolve(ROOT, "data/performance_history.csv");
  const historyRows = parsePerformanceHistoryCsv(readFileSync(csvPath, "utf-8"));

  const byEdinetCode = new Map<string, { year: number; ordinaryIncome: number }[]>();
  for (const row of historyRows) {
    const list = byEdinetCode.get(row.edinetCode);
    if (list === undefined) byEdinetCode.set(row.edinetCode, [row]);
    else list.push(row);
  }

  // データ全体の最終年。会社ごとの「新しさ」をこれと比べる。
  const latestYear = Math.max(...historyRows.map((r) => r.year));
  const years = new Set<number>();
  const perEmployee: (number | null)[] = [];
  const byIndustry = new Map<string, number[]>();
  let matched = 0;

  for (const row of rows) {
    const list = byEdinetCode.get(row.edinetCode);
    // **連結が無ければ単体で代用する**（連結財務諸表を作っていない191社）。
    const employees = row.employeesConsolidated ?? row.employeesNonConsolidated;
    if (list === undefined || list.length === 0 || !employees) {
      perEmployee.push(null);
      continue;
    }
    // その会社が持つ年のうち**新しい5つ**。決算期は会社ごとにずれるので、
    // 固定の年で切らずに会社ごとの並びから採る。
    const recent = [...list].sort((a, b) => b.year - a.year).slice(0, PERFORMANCE_YEARS);
    /*
     * **最新年が古すぎる会社は落とす。**
     *
     * 「直近5期」は最新年から遡って数えるので、最後に経常利益を開示したのが
     * 8年前の会社では 2014〜2018年の中央値が「稼ぐ力」として画面に出る。
     * **古い数字を最新のものとして見せない。** いまは該当0社で、ガードとして残す。
     * #911 の前は弘電社・キクカワエンタープライズの2社が当たっていたが、開示が古いのではなく、
     * 経常利益を「経常収益」の要素でタグ付けしていて取れていなかった（`performance/extract.py`）。
     */
    if (recent[0].year < latestYear - 1) {
      perEmployee.push(null);
      continue;
    }
    /*
     * **連結の経常利益が無い会社（IFRS・米国基準）は出さない**（Issue #911）。単体の経常利益を
     * 連結の従業員数で割った値は、連結の値の代わりにならない（`lib/profitBasis.ts`）。
     * 上の分母の代用（連結の従業員数が無ければ単体）は、単体がグループ全体の会社に限る。
     */
    if (isProfitBasisMismatched(recent[0], row.employeesConsolidated)) {
      perEmployee.push(null);
      continue;
    }
    for (const r of recent) years.add(r.year);
    const value = Math.round(median(recent.map((r) => r.ordinaryIncome)) / employees);
    perEmployee.push(value);
    matched++;
    const list2 = byIndustry.get(row.tse33);
    if (list2 === undefined) byIndustry.set(row.tse33, [value]);
    else list2.push(value);
  }

  // **業種中央値を併記しないと読み違える。** 一人当たり利益は海運業2,524万円・
  // 輸送用機器131万円と19倍開くので、全社を一列に並べるとレーダーが業種の
  // 当たり外れを表示するだけになる（spec 1.3）。**平均ではなく中央値**を採るのは
  // 1社の外れ値に引きずられないため（電気機器はキーエンスが桁で外れる）。
  const industryMedian = industries.map((name) => {
    const values = byIndustry.get(name);
    return values === undefined || values.length === 0 ? null : Math.round(median(values));
  });

  return {
    meta: {
      count: rows.length,
      matched,
      years: [...years].sort((a, b) => a - b),
    },
    /** `companies.rows` と同じ並び。**ずれると別の会社の稼ぐ力を出す。** */
    perEmployee,
    /** `companies.industries` と同じ並び。 */
    industryMedian,
  };
}

/**
 * レーダー4軸の相対位置（P1・#167・`docs/performance/spec.md` 2.1）。
 *
 * **ビルド時に確定させる。** 各軸のパーセンタイルは1,867社の分布が要るので、
 * リクエストごとに回すと Workers Free の CPU 予算（10ms）に踏み込む
 * ——`stats.json` の順位と同じ理由（`docs/company/company-page/design.md`）。
 *
 * **平均年収の軸はここに入れない。** あれだけは表示基準（実測値 / 年齢そろえ）で
 * 変わるので、`stats.json` の `rankAll` から表示時に出す（AC-11）。
 *
 * **規則は `web/features/company/lib/radar.ts` の1か所にある。** 代表値の選び方も
 * 順位の数え方もあちらから import する——ここに書き写すと、「図の頂点」と
 * 「図の下に出る値」が別の規約で選ばれることになる。
 *
 * **値そのものは持たせない。** 4軸の値はすべて別のファイルにあり、
 * 二重に持つと `radar.json` の `JSON.parse` が倍になる（0.264ms → 0.524ms）。
 * 表示側は `companies.json`・`performance.json`・`worklife.json` から引く。
 */
function buildRadar(
  rows: ReturnType<typeof parseUnifiedCsv>,
  companyRows: readonly (readonly (string | number)[])[],
  performance: ReturnType<typeof buildPerformance>
) {
  const byId = loadWorklifeCells();
  const numberOrNull = (raw: string | undefined) =>
    raw === undefined || raw === "" ? null : Number(raw);

  const paidLeaveValue: (number | null)[] = [];
  const overtimeValue: (number | null)[] = [];

  companyRows.forEach((company) => {
    const cells = byId.get(String(company[0]));
    const units = (namePrefix: string, valueSuffix: string) =>
      [1, 2, 3, 4, 5].map((n) => ({
        value: numberOrNull(cells?.[`${namePrefix}${n}${valueSuffix}`]),
      }));
    paidLeaveValue.push(
      cells === undefined
        ? null
        : representativeValue(numberOrNull(cells.paid_leave_all), units("paid_leave_unit", "_rate"))
    );
    overtimeValue.push(
      cells === undefined
        ? null
        : representativeValue(numberOrNull(cells.overtime_all), units("overtime_unit", "_hours"))
    );
  });

  return {
    meta: { count: companyRows.length, axes: ["paidLeave", "tenure", "profit", "overtime"] },
    paidLeave: ranks(paidLeaveValue),
    tenure: ranks(rows.map((row) => row.avgTenure)),
    profit: ranks(performance.perEmployee),
    // **残業だけは小さいほど上位。** 5軸すべてが「外側＝良い」で揃っていないと
    // レーダーは図として読めない（#154）。
    overtime: ranks(overtimeValue, true),
  };
}

/**
 * 稼ぐ力の10年推移（P2・#168・`docs/performance/spec.md` 2.3）。
 *
 * ```
 * その年の稼ぐ力 ＝ その年の経常利益 ÷ その年の連結従業員数
 * ```
 *
 * **年ごとに割る。** P0 の「5期の中央値 ÷ 当期の従業員数」とは分母が違う——
 * あちらは1点の代表値で、こちらは各年の実績になる。従業員数が10年で倍になった
 * 会社では、当期の分母で割った過去の年は実態と合わない。
 *
 * **従業員数はその年の書類の当期からしか取れない**（`extract.py` の注記）。
 * 遡って埋めた年（`back > 0`）には無いので、その年の書類が取れていない会社では
 * 経常利益はあっても稼ぐ力が出ない。**内挿しない**——推移の既存の扱いと同じで、
 * 欠けていること自体を画面に出す（AC-10）。
 *
 * **全年 `null` の会社はキーごと落とす。** 1,867社ぶんの空配列を配る意味がない。
 */
function buildProfitHistory(
  rows: ReturnType<typeof parseUnifiedCsv>,
  companyRows: readonly (readonly (string | number)[])[],
  endById: Readonly<Record<string, number>>
) {
  const csvPath = resolve(ROOT, "data/performance_history.csv");
  const historyRows = parsePerformanceHistoryCsv(readFileSync(csvPath, "utf-8"));

  /*
   * **窓は平均年収の推移（`history.json`）と同じ会社ごとの10年にそろえる**（refresh の D5）。
   *
   * CSV には窓より古い年も入っている——1書類が5期ぶんの経常利益を持つため（2017年の書類なら
   * 2013年まで）。だが**従業員数はその年の書類の当期からしか取れない**ので、書類の無い年は
   * 分母が無く稼ぐ力が出ない。それ以上に、**この節は平均年収推移と同じ10年を見比べるためのもの**
   * （アートボード 6e）で、片方だけ窓がずれると横軸が揃わない。**窓の右端は `history.json` の
   * `endById` だけが持つ**（画面は同じ年を3つの推移に渡す）。
   */
  const endByCode = new Map<string, number>();
  // **連結の経常利益が無い会社（IFRS・米国基準）は、窓に入れない**（Issue #911）。キーごと落ちるので、
  // 企業詳細では節ごと出ない。レーダーの稼ぐ力（`buildPerformance`）と同じ関数で判定する。
  const latestByCode = latestRowsByCode(historyRows);
  rows.forEach((row, i) => {
    const end = endById[companyRows[i][0] as string];
    if (end === undefined) return;
    if (isProfitBasisMismatched(latestByCode.get(row.edinetCode), row.employeesConsolidated))
      return;
    endByCode.set(row.edinetCode, end);
  });

  type Series = {
    profit: (number | null)[];
    income: (number | null)[];
    employees: (number | null)[];
  };
  const byEdinetCode = new Map<string, Series>();
  for (const row of historyRows) {
    const end = endByCode.get(row.edinetCode);
    if (end === undefined) continue;
    const i = indexInWindow(end, row.year);
    if (i === -1) continue;
    let series = byEdinetCode.get(row.edinetCode);
    if (series === undefined) {
      series = {
        profit: new Array<number | null>(HISTORY_SPAN).fill(null),
        income: new Array<number | null>(HISTORY_SPAN).fill(null),
        employees: new Array<number | null>(HISTORY_SPAN).fill(null),
      };
      byEdinetCode.set(row.edinetCode, series);
    }
    series.income[i] = row.ordinaryIncome;
    // 連結が無い年は単体で代用する（P0 と同じ規則）。
    const employees = row.employeesConsolidated ?? row.employeesNonConsolidated;
    if (employees) {
      series.employees[i] = employees;
      series.profit[i] = Math.round(row.ordinaryIncome / employees);
    }
  }

  const profit: Record<string, (number | null)[]> = {};
  const income: Record<string, (number | null)[]> = {};
  const employees: Record<string, (number | null)[]> = {};
  rows.forEach((row, i) => {
    const series = byEdinetCode.get(row.edinetCode);
    if (series === undefined || series.profit.every((v) => v === null)) return;
    const id = companyRows[i][0] as string;
    profit[id] = series.profit;
    income[id] = series.income;
    employees[id] = series.employees;
  });

  return { profit, income, employees };
}

/** 中央値。偶数個なら中央2つの平均。 */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 上限の定数をそのままメッセージに出す。**手で書くと定数を動かしたとき嘘になる。** */
function limitLabel(bytes: number): string {
  return `${bytes / 1024}KB`;
}

/**
 * 有報の書類 ID（`filings.json`）。C13・Issue #814（`docs/company/spec.md` 1.20）。
 *
 * **実測値の4項目を取った書類そのもの**（`ranking_unified.csv` の `doc_id`）。企業詳細は
 * これを EDINET の書類閲覧ページへのリンクにする。**持つのは ID だけで、URL は持たない**——
 * 閲覧ページの URL は公開 API ではなく EDINET の画面の URL なので、変わったときに作り直すのが
 * データではなく web の関数1つで済むようにする（`web/lib/data/sources.ts`）。
 *
 * **`summaries.json` と同じく ID の辞書**で、`/company/[id]` だけが import する。
 * `src/pages/index.astro` からは読まない（トップページの HTML を増やさない・AC-31）。
 */
function buildFilings(
  rows: ReturnType<typeof parseUnifiedCsv>,
  companyRows: readonly (readonly (string | number)[])[]
) {
  const byId: Record<string, string> = {};
  rows.forEach((row, i) => {
    // **全社にあることを確かめる。** 無い会社を黙って飛ばすと、その会社のページだけ
    // リンクが消えて誰も気づかない。形は EDINET の書類管理番号（`S` ＋英数字7桁）。
    if (!/^S[0-9A-Z]{7}$/.test(row.docId)) {
      throw new Error(`${row.name} の doc_id が書類管理番号の形でありません: "${row.docId}"`);
    }
    byId[companyRows[i][0] as string] = row.docId;
  });
  return { byId };
}

/**
 * 会社の説明文（`summaries.json`）。C7・Issue #161（親 #158・ADR-0010）。
 *
 * **`/company/[id]` だけが import する。`src/pages/index.astro` からは読まない**
 * ——トップページの HTML を1バイトも増やさないため（Issue #22）。渡すのは当該
 * 1社ぶんの文字列だけで、このファイル全体を props に載せない（AC-23）。
 *
 * **行の配列ではなく ID の辞書にする。** `worklife.json` や `radar.json` は
 * `companies.rows` と同じ並びの配列だが、あちらは全社を舐める場面（順位・軸）が
 * ある。説明文にはそれが無く、引くのは常に1社ぶんなので、**行がずれると別の会社の
 * 文を出すという危険を持ち込む理由がない。** 掲載の無い177社はキーごと落とす
 * （`history.json` と同じ扱い）——`undefined` がそのまま「説明文が無い」を表す。
 */
function buildSummaries(
  rows: ReturnType<typeof parseUnifiedCsv>,
  companyRows: readonly (readonly (string | number)[])[]
) {
  const csvText = readFileSync(resolve(ROOT, "data/company_summary.csv"), "utf-8");
  const table = parseCsv(csvText);
  const header = table[0] ?? [];
  const codeIndex = header.indexOf("edinet_code");
  const summaryIndex = header.indexOf("summary");
  const docIndex = header.indexOf("source_doc_id");
  const periodIndex = header.indexOf("source_period_end");
  if (codeIndex === -1 || summaryIndex === -1 || docIndex === -1 || periodIndex === -1) {
    throw new Error(
      "data/company_summary.csv に edinet_code / summary / source_doc_id / source_period_end の列がありません。" +
        "pipeline/summary/generate.py の merge を確認すること"
    );
  }

  const byEdinetCode = new Map<string, { summary: string; filing: FilingRef }>();
  for (const line of table.slice(1)) {
    const summary = line[summaryIndex] ?? "";
    if (summary === "") continue;
    const code = line[codeIndex] ?? "";
    byEdinetCode.set(code, {
      summary,
      filing: filingRef(line[docIndex] ?? "", line[periodIndex] ?? "", code),
    });
  }

  // **説明文を作った書類は別の辞書に置く**（refresh の D3）。説明文は島の props に載る
  // （`CompanyPageData.summary`）が、書類は「このページの出典」（島の外）だけが使う。
  const byId: Record<string, string> = {};
  const filingById: Record<string, FilingRef> = {};
  let matched = 0;
  rows.forEach((row, i) => {
    const entry = byEdinetCode.get(row.edinetCode);
    if (entry === undefined) return;
    matched++;
    byId[companyRows[i][0] as string] = entry.summary;
    filingById[companyRows[i][0] as string] = entry.filing;
  });

  // **突合が全件当たることを確かめる**（`buildWorklife` と同じガード）。CSV に
  // あって掲載社に無い会社が出るのは、母集団の側が変わったときだけ——**黙って
  // 「説明文の無い会社」として配ると、突合キーを間違えても気づけない。**
  if (matched !== byEdinetCode.size) {
    throw new Error(
      `company_summary.csv の ${byEdinetCode.size}社のうち ${matched}社しか掲載社に当たりません。` +
        "母集団（ranking_unified.csv）と突合キー（edinet_code）を確認すること"
    );
  }

  return { byId, filingById };
}

/**
 * 有報の要約と AI 分析（`analyses.json`）。C10・Issue #242（親 #214・ADR-0015）。
 *
 * **`summaries.json`（C7 の説明文）と同じ形——ID の辞書**にする。引くのは常に1社ぶんで、
 * 全社を舐める場面が無いため。**要約と分析は1つの記録に入れる**——別のファイルに
 * 分けると、片方だけある会社を作れてしまう（AC-28 は対で出すことを求めている）。
 *
 * **`src/pages/index.astro` からは読まない**（Issue #22・AC-30）。
 */
function buildAnalyses(
  rows: ReturnType<typeof parseUnifiedCsv>,
  companyRows: readonly (readonly (string | number)[])[]
) {
  const csvText = readFileSync(resolve(ROOT, "data/company_analysis.csv"), "utf-8");
  const table = parseCsv(csvText);
  const header = table[0] ?? [];
  const col = (name: string) => {
    const index = header.indexOf(name);
    if (index === -1) {
      throw new Error(
        `data/company_analysis.csv に ${name} の列がありません。pipeline/analysis/generate.py の merge を確認すること`
      );
    }
    return index;
  };
  const codeIndex = col("edinet_code");
  const summaryIndex = col("summary");
  const headlineIndex = col("headline");
  const analysisIndex = col("analysis");
  const sourcesIndex = col("sources");
  const generatedAtIndex = col("generated_at");
  const docIndex = col("source_doc_id");
  const periodIndex = col("source_period_end");

  const byEdinetCode = new Map<string, AnalysisRecord>();
  for (const line of table.slice(1)) {
    const code = line[codeIndex] ?? "";
    const record = toAnalysisRecord(
      {
        digest: line[summaryIndex] ?? "",
        headline: line[headlineIndex] ?? "",
        body: line[analysisIndex] ?? "",
        sources: line[sourcesIndex] ?? "",
        generatedAt: line[generatedAtIndex] ?? "",
        docId: line[docIndex] ?? "",
        periodEnd: line[periodIndex] ?? "",
      },
      code
    );
    if (record !== null) byEdinetCode.set(code, record);
  }

  const byId: Record<string, AnalysisRecord> = {};
  let matched = 0;
  rows.forEach((row, i) => {
    const record = byEdinetCode.get(row.edinetCode);
    if (record === undefined) return;
    matched++;
    byId[companyRows[i][0] as string] = record;
  });

  // **突合が全件当たることを確かめる**（`buildSummaries` と同じガード）。
  if (matched !== byEdinetCode.size) {
    throw new Error(
      `company_analysis.csv の ${byEdinetCode.size}社のうち ${matched}社しか掲載社に当たりません。` +
        "母集団（ranking_unified.csv）と突合キー（edinet_code）を確認すること"
    );
  }

  return { byId };
}

/**
 * 給与の決定方針の原文（C19・#852、`docs/company/spec.md` 1.23）。C18（#851）が有報から切り出した
 * `data/pay_policy.json` を、企業 ID の辞書にする。**本文のある会社だけ**を持ち、無い会社は
 * キーごと落とす（節ごと出さない）。
 *
 * **行の配列ではなく ID の辞書**（`summaries.json` と同じ）。全社を舐める場面が無く、行がずれると
 * 別の会社の方針を出す危険を持ち込む理由が無い。
 */
function buildPayPolicies(
  rows: ReturnType<typeof parseUnifiedCsv>,
  companyRows: readonly (readonly (string | number)[])[]
) {
  const source = JSON.parse(
    readFileSync(resolve(ROOT, "data/pay_policy.json"), "utf-8")
  ) as PayPolicyRow[];
  const byEdinetCode = new Map(source.map((row) => [row.edinet_code, row]));

  const byId: Record<string, PayPolicyRecord> = {};
  let matched = 0;
  rows.forEach((row, i) => {
    const policy = byEdinetCode.get(row.edinetCode);
    if (policy === undefined) return;
    matched++;
    /*
     * **原文の書類が数字の書類と違っても落とさない**（refresh の D3・spec 1.5）。以前（C19）は
     * 「古い書類の方針を新しい数字の隣に出さない」ために落としていたが、毎日の更新では数字が先に
     * 新しい書類へ替わり、給与の決定方針は書き直すまで前の書類のまま出る。節はその書類を指し、
     * ずれていればその期を名乗る（`web/features/company/lib/payPolicy.ts`）。
     */
    const record = toPayPolicyRecord(policy);
    if (record !== null) byId[companyRows[i][0] as string] = record;
  });

  // **突合が全件当たることを確かめる**（`buildSummaries` と同じガード）。
  if (matched !== byEdinetCode.size) {
    throw new Error(
      `pay_policy.json の ${byEdinetCode.size}社のうち ${matched}社しか掲載社に当たりません。` +
        "母集団（ranking_unified.csv）と突合キー（edinet_code）を確認すること"
    );
  }

  return { byId };
}

/**
 * 平均年収の10年推移（T0・`docs/timeseries/spec.md` 1.3）。
 *
 * キーは**企業ID**（証券コード／EDINETコード、ADR-0006）で `companies.json` の
 * `id` と一致する。CSV 側の主キーは `edinet_code`——証券コードは上場・廃止で
 * 変わるが EDINETコードは年をまたいで変わらないため、名寄せはあちらで行い、
 * ここで公開URLのIDに移し替える。
 *
 * **その年の有報が無ければ `null` を入れる。前後から内挿しない**（spec AC-4）。
 * 欠けていること自体を企業詳細ページで見せるため。
 *
 * **窓は会社ごとの直近10年**（refresh の D5・#875・`docs/refresh/history-window/design.md`）。
 * 右端（`endById`）はその会社の推移で値のある最新の年で、配列はそこから数えた10年ぶん。
 * 窓より古い年の行は出さない。全社共通の `years` は持たない——会社ごとに年が違うので、
 * 共通の年の並びで引くと別の年の値を読む。
 *
 * **平均年齢（`ageById`）も同じ行から取る**（T3・#827・spec AC-15）。平均年収と同じ書類の
 * 「従業員の状況」の値なので、別のファイルに分けない——分けると片方だけの会社や年を作れる。
 * 桁は有報のまま（`42.49` もある）で、丸めは画面で行う（`companies.json` と同じ扱い）。
 * **平均年収があって平均年齢が無い行が来たら落ちる。** 平均年収を捨てると AC-3 の突き合わせが
 * 黙って崩れ、空欄のまま出すと表に「◯◯万円・空欄」の行ができる。どちらも気づけないので、
 * 来たら抽出を見直す。いまの CSV には1行も無い（平均年収のある 26,865行すべてにある）。
 *
 * **在籍年数（`tenureById`）も同じ行から取る**（T4・#835・spec AC-17）。平均年齢と同じ理由で
 * ファイルを分けない。**平均年齢と違い、空欄を許す**——給与と年齢はタグ付けされていて勤続だけが
 * 無い書類があり（1行）、その年は在籍年数だけが `null` になる（平均年収の無い年は両方 `null`）。
 *
 * **業種の中央値（`tenureIndustryMedian`）はここで1回だけ数える**（spec AC-18）。並びは
 * `companies.industries` と同じ（`performance.json` の `industryMedian` と同じ引き方）で、
 * 各業種の配列は `medianYears`（全社の窓を覆う年）にそろえる。
 *
 * **`/` はこれを読まない。** 企業詳細ページだけが読む（Issue #22）。
 */
function buildHistory(
  rows: ReturnType<typeof parseUnifiedCsv>,
  companyRows: readonly (readonly (string | number)[])[],
  industries: readonly string[],
  /**
   * ランキングの外の会社（D9・D11）。**推移は作るが、業種の中央値には数えない**——中央値は母集団の性質で、
   * 業種の添字も `unranked.json` のプールを指していて `industries` とは別物。
   */
  unranked: {
    rows: ReturnType<typeof parseUnifiedCsv>;
    companyRows: readonly (readonly (string | number)[])[];
  } = { rows: [], companyRows: [] }
) {
  const csvPath = resolve(ROOT, "data/salary_history.csv");
  const historyRows = parseSalaryHistoryCsv(readFileSync(csvPath, "utf-8"));
  for (const row of historyRows) {
    if (row.avgAge === null) {
      throw new Error(
        `data/salary_history.csv の ${row.edinetCode} ${row.year}年に平均年収はあるが平均年齢がありません`
      );
    }
  }
  const ends = windowEnds(historyRows);
  const pageRows = [...rows, ...unranked.rows];
  const pageCompanyRows = [...companyRows, ...unranked.companyRows];
  checkWindowEnds(pageRows, historyRows, ends);

  // edinet_code → その会社の窓の配列（平均年収・平均年齢・在籍年数を同じ添字で持つ）
  type Series = {
    salary: (number | null)[];
    age: (number | null)[];
    tenure: (number | null)[];
  };
  const empty = () => new Array<number | null>(HISTORY_SPAN).fill(null);
  const byEdinetCode = new Map<string, Series>();
  for (const row of historyRows) {
    const k = indexInWindow(ends.get(row.edinetCode)!, row.year);
    // 窓より古い年は出さない（右端から数えて10年より前）
    if (k === -1) continue;
    let series = byEdinetCode.get(row.edinetCode);
    if (series === undefined) {
      series = { salary: empty(), age: empty(), tenure: empty() };
      byEdinetCode.set(row.edinetCode, series);
    }
    series.salary[k] = row.avgSalary;
    series.age[k] = row.avgAge;
    series.tenure[k] = row.avgTenure;
  }

  // 企業ID に移し替える。companies.json と同じ順・同じIDで引けるようにする。
  const endById: Record<string, number> = {};
  const byId: Record<string, (number | null)[]> = {};
  const ageById: Record<string, (number | null)[]> = {};
  const tenureById: Record<string, (number | null)[]> = {};
  pageRows.forEach((row, i) => {
    const series = byEdinetCode.get(row.edinetCode);
    if (series === undefined) return;
    const id = pageCompanyRows[i][0] as string;
    endById[id] = ends.get(row.edinetCode)!;
    byId[id] = series.salary;
    ageById[id] = series.age;
    tenureById[id] = series.tenure;
  });

  /*
   * **業種の中央値は年ごとに、その年に値を持つ会社で数える**（spec 1.10・AC-18）。会社の窓とは
   * 関係なく CSV の行から数える——中央値はその年の性質で、どの会社の窓に入るかでは変わらない。
   * 並べる年は全社の窓を覆う範囲（`medianYears`）で、画面は会社の窓の年だけを引く。
   */
  const medianYears = coveringYears(Object.values(endById));
  const yearIndex = new Map(medianYears.map((y, k) => [y, k]));
  const industryOf = new Map(rows.map((row, i) => [row.edinetCode, companyRows[i][2] as number]));
  // 業種の添字 → 年 → その年に在籍年数を持つ会社の値
  const tenureByIndustry = industries.map(() => medianYears.map((): number[] => []));
  for (const row of historyRows) {
    const industry = industryOf.get(row.edinetCode);
    const k = yearIndex.get(row.year);
    if (industry === undefined || k === undefined || row.avgTenure === null) continue;
    tenureByIndustry[industry][k].push(row.avgTenure);
  }

  return {
    endById,
    byId,
    ageById,
    tenureById,
    medianYears,
    tenureIndustryMedian: tenureByIndustry.map((byYear) =>
      byYear.map((values) => tenureIndustryMedian(values))
    ),
  };
}

/**
 * **窓の右端の行は、数字の書類の行でなければならない**（refresh の D5）。
 *
 * 右端は推移で値のある最新の年なので、推移にだけ新しい書類の行が入ると（`history.py` を取得の窓の
 * 終わりより後の書類一覧で回した等）、ランキングの数字より新しい年が推移の右端に出る。逆に数字の
 * 書類の行が推移に無ければ、ランキングと推移の最新の年が食い違う。どちらも黙って出ると気づけない。
 */
function checkWindowEnds(
  rows: ReturnType<typeof parseUnifiedCsv>,
  historyRows: readonly { edinetCode: string; year: number; docId: string }[],
  ends: ReadonlyMap<string, number>
): void {
  const endDoc = new Map<string, string>();
  for (const row of historyRows) {
    if (row.year === ends.get(row.edinetCode)) endDoc.set(row.edinetCode, row.docId);
  }
  const off = rows.filter(
    (row) => endDoc.has(row.edinetCode) && endDoc.get(row.edinetCode) !== row.docId
  );
  if (off.length > 0) {
    throw new Error(
      `推移の最新の年の書類が、数字の書類（ranking_unified.csv の doc_id）と違う会社が ${off.length}社あります: ` +
        off
          .slice(0, 5)
          .map((row) => `${row.edinetCode} ${row.docId} ≠ ${endDoc.get(row.edinetCode)}`)
          .join(", ")
    );
  }
}

/**
 * 在籍年数の業種の中央値（T4・#835・spec AC-18）。**業種はいまの業種**（`companies.json` の
 * `tse33`）で、**その年に値を持つ会社だけ**で数える——過去の年ほど母集団が小さい。
 *
 * **同業が3社未満の年は出さない。** 1社なら中央値はその会社の値そのもので、2社なら2社の
 * 平均になる。どちらも「業種の水準」とは呼べない。当たるのは空運業の2017・2018年だけ
 * （値を持つのはアジア航測1社。日本航空のページでは、自社に値の無い年にだけ点線が出ていた）。
 *
 * **小数第2位で丸める。** 偶数個のときの平均が `16.349999…` のような浮動小数の端数を持つ。
 * 画面は小数第1位で出すので、第2位まで残せば丸めの向きは変わらない。
 */
function tenureIndustryMedian(values: readonly number[]): number | null {
  if (values.length < TENURE_MEDIAN_MIN_COMPANIES) return null;
  return Math.round(median(values) * 100) / 100;
}

/** 業種の中央値を出す最少の社数（`tenureIndustryMedian`）。テストも同じ値を読む。 */
export const TENURE_MEDIAN_MIN_COMPANIES = 3;

/**
 * 働きやすさ指標（`worklife.json`）。W0・Issue #149。
 *
 * **`/company/[id]` だけが import する。`app/page.tsx` からは読まない**
 * ——トップページのHTML（gzip 62KB）を1バイトも増やさないため（Issue #22）。
 *
 * **行は `companies.rows` と同じ並びにする。** `stats.json` と同じ理由で、
 * **行がずれると別の会社の残業時間を出す。** データが無い会社には `0` を置く。
 * 並びの定義は `pipeline/worklife/json.ts` の1か所にある。
 *
 * 注釈・説明（716社）は本文が長い（平均186字）ので、行の配列とは別に持つ。
 * 数値だけを読む場面で長い文字列を跨がずに済む。
 */
function loadWorklifeCells(): Map<string, Record<string, string>> {
  const csvText = readFileSync(resolve(ROOT, "data/worklife.csv"), "utf-8");
  const table = parseCsv(csvText);
  const header = table[0] ?? [];
  const byId = new Map<string, Record<string, string>>();
  for (const line of table.slice(1)) {
    const cells: Record<string, string> = {};
    header.forEach((name, i) => (cells[name] = line[i] ?? ""));
    byId.set(cells.id, cells);
  }
  return byId;
}

/**
 * 働きやすさ（`worklife.json`）。**行の並びごとに1つずつ作る**（D9・#879）——母集団の
 * `companies.rows` と、ランキングの外の会社の `unranked.json` の `rows`。どちらも行と同じ並びの配列で、
 * 文字列プールもそれぞれに持つ。**突合は全部の並びを合わせて見る**（worklife.csv の全行が
 * どこかの会社に当たること）。
 */
function buildWorklife(groups: readonly (readonly (readonly (string | number)[])[])[]) {
  const byId = loadWorklifeCells();

  let total = 0;
  const built = groups.map((companyRows) => {
    const pool = new StringPool();
    const rows: (WorklifeRow | 0)[] = [];
    const notes: (string | 0)[] = [];
    let matched = 0;
    for (const company of companyRows) {
      const cells = byId.get(String(company[0]));
      if (cells === undefined) {
        rows.push(0);
        notes.push(0);
        continue;
      }
      matched++;
      rows.push(encodeRow(cells, pool));
      notes.push(cells.wage_gap_note === "" ? 0 : cells.wage_gap_note);
    }
    total += matched;
    return {
      meta: {
        source: "mhlw-positivedb",
        matched,
        count: companyRows.length,
      },
      pool: pool.values,
      rows,
      notes,
    };
  });
  if (total !== byId.size) {
    throw new Error(
      `worklife.csv の${byId.size}行のうち${total}行しか companies に紐づきませんでした`
    );
  }
  return built;
}

interface CompaniesShape {
  industries: string[];
  curveKeys: string[];
  rows: readonly (string | number)[][];
}

/**
 * 企業詳細ページ（`/company/[id]`）が使う母集団統計。
 *
 * 順位は「その表示基準で全1,867社を並べたときの位置」なので、1社ぶんを出すにも
 * 母集団全体の値が要る。リクエストのたびに 1,867社 × 8年齢 ＝ 約15,000回の補間を
 * 回すのは、Workers Free の CPU 10ms/リクエスト制約に対して割に合わない
 * （`docs/ranking/ssr-migration/design.md` の実測でトップページが既に20〜28ms）。
 * ビルド時に確定させ、リクエスト時は当該1社ぶんの16回の補間だけにする。
 *
 * **表示基準は `bases` の並び（先頭が実測値、続いて8年齢）**（ADR-0007）。実測値の
 * 順位・偏差値は有報の平均年間給与そのままの分布に対する値で、年齢そろえのそれとは
 * 別物になる。
 *
 * 会社IDをキーにした辞書ではなく `rows` と同じ並びの配列にしている。ページは
 * id から行番号を引く必要が既にあり、その添字をそのまま使えるため。
 * **行がずれると別の会社の順位を、列がずれると別の表示基準の順位を出してしまうので、
 * `companies` を組み立てたのと同じ配列から作り、`build-data.test.ts` で固定する。**
 */
function buildStats(
  companies: CompaniesShape,
  curves: { agePoints: number[]; curves: Record<string, number[]> }
) {
  const ages = [...TARGET_AGES];
  // 表示基準の並び。先頭の null が「実測値」（有報の平均年間給与そのまま）で、
  // 残りが「年齢そろえ」の8年齢。population / rankAll / rankIndustry はすべて
  // この並びの添字で引く（ADR-0007）。
  const bases: (number | null)[] = [null, ...ages];
  const rows = companies.rows;

  // 円に直したカーブは産業大分類ごとに1本しかない。1,867行ぶん作り直さない。
  const curvesInYen = new Map<string, number[]>();
  const curveValuesFor = (curveKey: string) => {
    let values = curvesInYen.get(curveKey);
    if (values === undefined) {
      values = curveValuesInYen(curves.curves[curveKey]);
      curvesInYen.set(curveKey, values);
    }
    return values;
  };

  // [行][表示基準] の金額。実測値の列だけは補正を通さず avgSalary をそのまま入れる。
  const estimates = rows.map((row) => {
    const curveValues = curveValuesFor(companies.curveKeys[row[3] as number]);
    const avgSalary = row[6] as number;
    return bases.map((basis) =>
      basis === null
        ? avgSalary
        : estimateSalary(avgSalary, row[4] as number, curveValues, curves.agePoints, basis)
    );
  });

  const population = bases.map((_, k) => {
    const values = estimates.map((e) => e[k]);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    // 母標準偏差（n で割る）。対象は「掲載している1,867社」そのもので、
    // そこから母集団を推定しているわけではない。
    const variance = values.reduce((s, x) => s + (x - mean) ** 2, 0) / values.length;
    return { mean: Math.round(mean), sd: Math.round(Math.sqrt(variance)) };
  });

  // 中位と分布の形（C2・`docs/company/spec.md` 1.13）。平均との差だけでは、右に
  // 強く裾を引く分布の中でその会社が「やや上」なのか「裾のほう」なのかが分からない。
  const distribution = bases.map((_, k) => buildDistribution(estimates.map((e) => e[k])));

  const industryCounts = companies.industries.map(
    (_, i) => rows.filter((row) => row[2] === i).length
  );

  // 同額は同順位（自分より高い会社の数 ＋ 1）。
  const rankWithin = (memberIndexes: number[], k: number) => {
    const sorted = [...memberIndexes].sort((a, b) => estimates[b][k] - estimates[a][k]);
    const rankByIndex = new Map<number, number>();
    let higher = 0;
    for (let pos = 0; pos < sorted.length; pos++) {
      if (pos > 0 && estimates[sorted[pos]][k] < estimates[sorted[pos - 1]][k]) {
        higher = pos;
      }
      rankByIndex.set(sorted[pos], higher + 1);
    }
    return rankByIndex;
  };

  const allIndexes = rows.map((_, i) => i);
  const industryIndexes = companies.industries.map((_, i) =>
    allIndexes.filter((j) => rows[j][2] === i)
  );

  const rankAll = rows.map(() => new Array<number>(bases.length));
  const rankIndustry = rows.map(() => new Array<number>(bases.length));
  for (let k = 0; k < bases.length; k++) {
    for (const [i, rank] of rankWithin(allIndexes, k)) rankAll[i][k] = rank;
    for (const members of industryIndexes) {
      for (const [i, rank] of rankWithin(members, k)) rankIndustry[i][k] = rank;
    }
  }

  return {
    bases,
    count: rows.length,
    population,
    distribution,
    industryCounts,
    rankAll,
    rankIndustry,
  };
}

/** ヒストグラムの階級幅の候補（円）。読者が読める丸い数字だけを使う。 */
const HISTOGRAM_WIDTH_LADDER = [10, 20, 25, 50, 100, 200, 250, 500, 1000].map((v) => v * 10_000);
const HISTOGRAM_BINS = 9;

/**
 * 1つの表示基準ぶんの中位と9ビンのヒストグラム（spec 1.13）。
 *
 * **階級を固定値にできない。** 25歳そろえの分布は 249〜788万円、実測値は
 * 332〜2,178万円で、同じ区切りを当てると片方は9ビンのうち7つが空になる。
 * 表示基準ごとに幅と下限を決める。
 *
 * 幅は「2〜95パーセンタイルが9ビンに収まる最小の丸い数字」。**両端のビンは外側を
 * 吸収する**（`min` 未満は先頭、`min + 幅×8` 以上は末尾）——最大2,178万円まで
 * 等間隔で並べると、実データの9割が最初の2ビンに潰れるため。ラベルは
 * 「◯万円未満」「◯万円以上」になる。
 */
function buildDistribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const span = at(0.95) - at(0.02);
  const width =
    HISTOGRAM_WIDTH_LADDER.find((w) => w * HISTOGRAM_BINS >= span) ??
    HISTOGRAM_WIDTH_LADDER[HISTOGRAM_WIDTH_LADDER.length - 1];
  const min = Math.floor(at(0.02) / width) * width;

  const counts = new Array<number>(HISTOGRAM_BINS).fill(0);
  for (const value of sorted) {
    const bin = Math.floor((value - min) / width);
    counts[Math.max(0, Math.min(HISTOGRAM_BINS - 1, bin))] += 1;
  }

  // 中位は実在する会社の金額をそのまま採る（偶数件でも中央2件を平均しない）。
  // 「この会社が中位」と言えるほうが読者に説明しやすい。
  return { median: sorted[Math.floor(sorted.length / 2)], min, width, counts };
}

/**
 * 派生データが母集団の何割を覆えているか（E2・`docs/expansion/spec.md` AC-8）。
 *
 * **新しく入った会社だけ中身が空になる状態を、気づけないまま公開しない。** 母集団を
 * 広げると、追随していない施策（ロゴ・10年推移・働きやすさ指標・稼ぐ力）は
 * 新規社ぶんがまるごと欠ける。**欠けても画面は壊れない**（どれも「掲載なし」の
 * 表示を持っている）ので、**数を出さないと気づけない。**
 */
function coverage(matched: number, total: number): string {
  return `${matched}/${total}社（${((matched / total) * 100).toFixed(1)}%）`;
}

/**
 * ロゴの調達済み社数。**`build:data` の生成物ではない**（`build:logos` が作る）が、
 * AC-8 が名指しする4つのうちの1つなので同じサマリーに並べる。無い環境（クローン
 * 直後など）では黙って飛ばす——ロゴが無いことはビルドの失敗ではない。
 */
function logoCount(): number | null {
  try {
    const raw = readFileSync(resolve(ROOT, "../web/public/data/logos.json"), "utf-8");
    return Object.keys(JSON.parse(raw).byId ?? {}).length;
  } catch {
    return null;
  }
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const outIndex = process.argv.indexOf("--out");
  const out = outIndex >= 0 ? process.argv[outIndex + 1] : "public/data";
  const outDir = resolve(ROOT, out);
  const result = buildData(outDir);
  const { from, to } = result.companies.meta.fiscalPeriodRange;
  // **決算期の幅をサマリーに出す**（E1）。代表が過半に届かなければ落とす、という
  // 旧ガードを外したぶん、幅がどうなっているかは毎回目に入るようにしておく。
  console.log(
    `${result.companiesPath}: ${result.companies.rows.length}行, gzip ${(result.gzipSize / 1024).toFixed(1)}KB` +
      `, 決算期 ${from}〜${to}（${result.companies.periods.length}種類）`
  );
  // ランキングの外の会社（ADR-0018 とその追記）。企業ページは unranked.json から残す（D9・D11）。
  // ランキングと母集団の統計には入らない。理由ごとに数える
  for (const [reason, label] of [
    ["lapsed", "最後の有報から24か月"],
    ["belowLine", "単体従業員の線を割った"],
  ] as const) {
    const names = result.unranked.filter((_, i) => result.unrankedReasons[i] === reason);
    console.log(
      `ランキングの外の会社（${label}・企業ページは残す）: ${names.length}社` +
        names
          .slice(0, 5)
          .map((r) => ` ${r.name}`)
          .join("")
    );
  }
  const behind = result.textBehind;
  console.log(
    `数字より前の書類のままの文章: 説明文 ${behind.description}社・要約と分析 ${behind.analysis}社・` +
      `給与の決定方針 ${behind.payPolicy}社`
  );
  console.log(result.curvesPath);
  console.log(
    `${result.statsPath}: ${result.stats.bases.length}表示基準 × ${result.stats.count}社`
  );
  // **母集団に対する割合を添える**（E2・AC-8）。社数だけだと、母集団が広がった
  // ときに「追随していない施策がどれだけ欠けているか」が読み取れない。
  const total = result.companies.meta.count;
  // 会社ごとのデータ（推移・説明文・書類 等）はランキングの外の会社のぶんも持つ（D9・D11）ので、分母も合わせる
  const pageTotal = total + result.unranked.length;
  // **窓の右端ごとの社数を出す**（refresh の D5）。有報が出た会社から右端が1年ずつ進むので、
  // 毎日の更新でどれだけの会社が新しい年に移ったかがここで読める。
  const endCounts = new Map<number, number>();
  for (const end of Object.values(result.history.endById)) {
    endCounts.set(end, (endCounts.get(end) ?? 0) + 1);
  }
  const endsLabel = [...endCounts]
    .sort(([a], [b]) => b - a)
    .map(([end, n]) => `${end}年 ${n}社`)
    .join("・");
  console.log(
    `${result.historyPath}: ${coverage(Object.keys(result.history.byId).length, pageTotal)} × ` +
      `${HISTORY_SPAN}年（右端 ${endsLabel}）, gzip ${(result.historyGzipSize / 1024).toFixed(1)}KB`
  );
  console.log(
    `${result.worklifePath}: ${coverage(result.worklife.meta.matched, total)}, ` +
      `gzip ${(result.worklifeGzipSize / 1024).toFixed(1)}KB`
  );
  console.log(
    `${result.performancePath}: ${coverage(result.performance.meta.matched, total)} ` +
      `（${result.performance.meta.years.at(0)}〜${result.performance.meta.years.at(-1)}年）, ` +
      `gzip ${(result.performanceGzipSize / 1024).toFixed(1)}KB`
  );
  console.log(
    `${result.radarPath}: ${result.radar.meta.axes.length}軸 × ${coverage(result.radar.meta.count, total)}, ` +
      `gzip ${(result.radarGzipSize / 1024).toFixed(1)}KB`
  );
  console.log(
    `${result.profitHistoryPath}: ${coverage(Object.keys(result.profitHistory.profit).length, pageTotal)} × ` +
      `${HISTORY_SPAN}年, gzip ${(result.profitHistoryGzipSize / 1024).toFixed(1)}KB`
  );
  console.log(
    `${result.summariesPath}: ${coverage(Object.keys(result.summaries.byId).length, pageTotal)}, ` +
      `gzip ${(result.summariesGzipSize / 1024).toFixed(1)}KB`
  );
  console.log(
    `${result.analysesPath}: ${coverage(Object.keys(result.analyses.byId).length, pageTotal)}, ` +
      `gzip ${(result.analysesGzipSize / 1024).toFixed(1)}KB`
  );
  console.log(
    `${result.filingsPath}: ${coverage(Object.keys(result.filings.byId).length, pageTotal)}, ` +
      `gzip ${(result.filingsGzipSize / 1024).toFixed(1)}KB`
  );
  // **母集団は2,961社で、改正前の様式の会社（決算期末が2026年3月31日より前）にはそもそも無い**
  // ので、割合は他のファイルのように100%へ近づかない。翌年のデータ更新で全社が新しい様式になる。
  console.log(
    `${result.payPoliciesPath}: ${coverage(Object.keys(result.payPolicies.byId).length, pageTotal)}, ` +
      `gzip ${(result.payPoliciesGzipSize / 1024).toFixed(1)}KB`
  );

  // ロゴだけは別のコマンドが作るので、パスではなく施策名で出す（E3・#175 で追随する）。
  const logos = logoCount();
  console.log(`logos.json（build:logos）: ${logos === null ? "未生成" : coverage(logos, total)}`);
}
