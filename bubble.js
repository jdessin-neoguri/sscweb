// -------------------------------------
// 버블 뷰 (간단 버전)
// 곡 하나 = 버블 하나. 태그·언어·국가(거리)·아티스트가 비슷한 곡끼리 가까이 모입니다.
// script.js의 songs / showSingleSongDetail / getCountryName, geo-data.js의 COUNTRY_CENTROIDS,
// d3(forceSimulation, zoom)를 그대로 사용합니다.
// -------------------------------------

const BUBBLE_W = 1000;
const BUBBLE_H = 640;
const BUBBLE_R = 7;
const BUBBLE_NEIGHBORS = 3;      // 곡마다 가장 비슷한 곡 n개와 연결
const BUBBLE_MIN_SIM = 0.08;     // 이보다 안 비슷하면 연결하지 않음 (억지로 붙지 않게)
const BUBBLE_COLOR_GROUPS = 5;   // 가장 많은 언어 n개에 색을 주고, 나머지는 회색

const bubbleSvgEl = document.getElementById("bubble-svg");
const bubblePreview = document.getElementById("bubble-preview");
const bubbleLegend = document.getElementById("bubble-legend");

let bubbleBuilt = false;
let bubbleNodes = [];
let bubbleLinks = [];
let bubbleCircleSel = null;
let bubbleZoom = null;
let bubbleSelectedId = null;

// ---------- 유사도 ----------

// 값이 드물수록 더 크게 치는 Jaccard (흔한 태그 '팝'보다 드문 태그 '보사노바'가 더 큰 단서)
// a, b는 Set. 곡 쌍을 40만 번 비교하므로 Set을 미리 만들어 두고 씁니다.
function bubbleWeightedJaccard(setA, setB, weightOf) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  let union = 0;
  setA.forEach(v => {
    const w = weightOf(v);
    union += w;
    if (setB.has(v)) inter += w;
  });
  setB.forEach(v => {
    if (!setA.has(v)) union += weightOf(v);
  });
  return union === 0 ? 0 : inter / union;
}

function bubbleHaversineKm([lon1, lat1], [lon2, lat2]) {
  const rad = d => (d * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// 국가 코드 두 개 사이의 유사도 0~1 (같은 나라 1, 약 3000km에서 0.37). 좌표를 모르면 0
const bubbleCountrySimCache = new Map();
function bubbleCountryPairSimilarity(ca, cb) {
  if (ca === cb) return 1;
  const key = ca < cb ? `${ca}|${cb}` : `${cb}|${ca}`;
  let sim = bubbleCountrySimCache.get(key);
  if (sim === undefined) {
    const pa = typeof COUNTRY_CENTROIDS !== "undefined" ? COUNTRY_CENTROIDS[ca] : null;
    const pb = typeof COUNTRY_CENTROIDS !== "undefined" ? COUNTRY_CENTROIDS[cb] : null;
    sim = pa && pb ? Math.exp(-bubbleHaversineKm(pa, pb) / 3000) : 0;
    bubbleCountrySimCache.set(key, sim);
  }
  return sim;
}

// 두 곡의 국가들 중 가장 가까운 쌍 기준
function bubbleGeoSimilarity(songA, songB) {
  let best = 0;
  for (const ca of songA.countries) {
    for (const cb of songB.countries) {
      const sim = bubbleCountryPairSimilarity(ca, cb);
      if (sim > best) best = sim;
    }
  }
  return best;
}

function bubbleFrequency(field) {
  const freq = new Map();
  songs.forEach(song => (song[field] || []).forEach(v => freq.set(v, (freq.get(v) || 0) + 1)));
  return freq;
}

// 곡 두 개 -> 0~1 유사도를 돌려주는 함수를 만들어 줌
function bubbleBuildSimilarity() {
  const tagFreq = bubbleFrequency("tags");
  const langFreq = bubbleFrequency("language");
  const peopleFreq = new Map();

  const peopleOf = song => new Set([...(song.artist || []), ...(song.songwriters || [])]);
  const sets = new Map();
  songs.forEach(song => {
    const people = peopleOf(song);
    people.forEach(v => peopleFreq.set(v, (peopleFreq.get(v) || 0) + 1));
    sets.set(song, {
      tags: new Set(song.tags || []),
      lang: new Set(song.language || []),
      people
    });
  });

  const rarity = freq => v => 1 / Math.log2((freq.get(v) || 1) + 1.5);
  const tagW = rarity(tagFreq);
  const langW = rarity(langFreq);
  const peopleW = rarity(peopleFreq);

  // 가중치: 태그 40 · 언어 20 · 국가(거리) 25 · 사람 15
  return (a, b) => {
    const sa = sets.get(a);
    const sb = sets.get(b);
    return (
      0.40 * bubbleWeightedJaccard(sa.tags, sb.tags, tagW) +
      0.20 * bubbleWeightedJaccard(sa.lang, sb.lang, langW) +
      0.25 * bubbleGeoSimilarity(a, b) +
      0.15 * bubbleWeightedJaccard(sa.people, sb.people, peopleW)
    );
  };
}

// ---------- 데이터 만들기 ----------

function bubbleBuildData() {
  const similarity = bubbleBuildSimilarity();
  const n = songs.length;

  // 가장 많은 언어 순으로 색 그룹 번호(1~5) 부여, 그 밖은 0(회색)
  const langCount = bubbleFrequency("language");
  const topLanguages = [...langCount.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, BUBBLE_COLOR_GROUPS)
    .map(([lang]) => lang);

  bubbleNodes = songs.map((song, i) => {
    const idx = topLanguages.indexOf((song.language || [])[0]);
    return { index: i, song, group: idx + 1 }; // idx -1 → 0(기타)
  });

  const linkMap = new Map();
  for (let i = 0; i < n; i++) {
    const scored = [];
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const sim = similarity(songs[i], songs[j]);
      if (sim >= BUBBLE_MIN_SIM) scored.push([j, sim]);
    }
    scored.sort((a, b) => b[1] - a[1]);
    scored.slice(0, BUBBLE_NEIGHBORS).forEach(([j, sim]) => {
      const key = i < j ? `${i}-${j}` : `${j}-${i}`;
      if (!linkMap.has(key)) linkMap.set(key, { source: i, target: j, sim });
    });
  }
  bubbleLinks = [...linkMap.values()];

  return topLanguages;
}

// ---------- 배치 (force simulation을 미리 돌려서 정지 상태로 그림) ----------

function bubbleLayout() {
  // 위치를 무작위로 흩뿌린 뒤 시뮬레이션
  bubbleNodes.forEach(node => {
    node.x = BUBBLE_W / 2 + (Math.random() - 0.5) * 300;
    node.y = BUBBLE_H / 2 + (Math.random() - 0.5) * 200;
    node.vx = 0;
    node.vy = 0;
  });

  const sim = d3.forceSimulation(bubbleNodes)
    .force("link", d3.forceLink(bubbleLinks)
      .distance(d => 14 + (1 - d.sim) * 40)
      .strength(d => 0.2 + d.sim * 0.8))
    .force("charge", d3.forceManyBody().strength(-14))
    .force("collide", d3.forceCollide(BUBBLE_R + 1.5))
    .force("x", d3.forceX(BUBBLE_W / 2).strength(0.04))
    .force("y", d3.forceY(BUBBLE_H / 2).strength(0.06))
    .alphaDecay(0.04)   // 기본(0.0228)보다 빨리 식혀서 계산량을 절반쯤으로
    .stop();

  const ticks = Math.ceil(Math.log(sim.alphaMin()) / Math.log(1 - sim.alphaDecay()));
  for (let i = 0; i < ticks; i++) sim.tick();

  // 결과가 화면(viewBox)보다 크거나 치우쳐 있으면, 비율은 그대로 두고 화면에 꼭 맞게 옮김
  const pad = 24;
  const xs = bubbleNodes.map(n => n.x);
  const ys = bubbleNodes.map(n => n.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const scale = Math.min(
    (BUBBLE_W - pad * 2) / Math.max(maxX - minX, 1),
    (BUBBLE_H - pad * 2) / Math.max(maxY - minY, 1)
  );
  const offsetX = (BUBBLE_W - (maxX - minX) * scale) / 2 - minX * scale;
  const offsetY = (BUBBLE_H - (maxY - minY) * scale) / 2 - minY * scale;
  bubbleNodes.forEach(n => {
    n.x = n.x * scale + offsetX;
    n.y = n.y * scale + offsetY;
  });
}

// ---------- 그리기 ----------

function bubbleColorClass(node) {
  return node.group > 0 ? `bubble-dot bubble-g${node.group}` : "bubble-dot bubble-g0";
}

function bubbleDraw() {
  const svg = d3.select(bubbleSvgEl);
  svg.selectAll("*").remove();

  const root = svg.append("g").attr("class", "bubble-root");

  root.append("g").attr("class", "bubble-links")
    .selectAll("line")
    .data(bubbleLinks)
    .join("line")
    .attr("class", "bubble-link")
    .attr("x1", d => d.source.x)
    .attr("y1", d => d.source.y)
    .attr("x2", d => d.target.x)
    .attr("y2", d => d.target.y);

  bubbleCircleSel = root.append("g").attr("class", "bubble-dots")
    .selectAll("circle")
    .data(bubbleNodes)
    .join("circle")
    .attr("class", bubbleColorClass)
    .attr("cx", d => d.x)
    .attr("cy", d => d.y)
    .attr("r", BUBBLE_R)
    .attr("tabindex", 0)
    .attr("role", "button")
    .attr("aria-label", d => `${d.song.title} — ${(d.song.artist || []).join(", ")}`)
    .on("click", (event, d) => {
      event.stopPropagation();
      bubbleOnClick(d);
    })
    .on("keydown", (event, d) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        bubbleOnClick(d);
      }
    });

  bubbleCircleSel.append("title").text(d => d.song.title);

  bubbleZoom = d3.zoom()
    .scaleExtent([0.6, 8])
    .on("zoom", event => root.attr("transform", event.transform));

  svg.call(bubbleZoom).on("dblclick.zoom", null);
  svg.on("click", bubbleClosePreview);
}

function bubbleDrawLegend(topLanguages) {
  bubbleLegend.replaceChildren();
  topLanguages.forEach((lang, i) => {
    const item = document.createElement("span");
    item.className = "bubble-legend-item";
    const dot = document.createElement("span");
    dot.className = `bubble-legend-dot bubble-g${i + 1}`;
    item.append(dot, document.createTextNode(lang));
    bubbleLegend.append(item);
  });
  const other = document.createElement("span");
  other.className = "bubble-legend-item";
  const dot = document.createElement("span");
  dot.className = "bubble-legend-dot bubble-g0";
  other.append(dot, document.createTextNode("그 외 언어"));
  bubbleLegend.append(other);
}

// ---------- 미리보기 / 이동 ----------

function bubbleOnClick(node) {
  // 이미 미리보기가 떠 있는 버블을 다시 누르면 곡 상세로
  if (bubbleSelectedId === node.song.id && !bubblePreview.classList.contains("hidden")) {
    showSingleSongDetail(node.song);
    return;
  }
  bubbleShowPreview(node);
}

function bubbleShowPreview(node) {
  const song = node.song;
  bubbleSelectedId = song.id;

  bubbleCircleSel.classed("is-selected", d => d === node);
  // 선택한 곡과 이어진 곡 강조
  const neighborIdx = new Set();
  bubbleLinks.forEach(l => {
    if (l.source === node) neighborIdx.add(l.target.index);
    if (l.target === node) neighborIdx.add(l.source.index);
  });
  bubbleCircleSel.classed("is-neighbor", d => neighborIdx.has(d.index));
  d3.select(bubbleSvgEl).classed("has-selection", true);

  const metaParts = [];
  if (song.year) metaParts.push(song.year);
  if ((song.language || []).length) metaParts.push(song.language.join(", "));
  if ((song.countries || []).length) metaParts.push(song.countries.map(getCountryName).join(", "));

  bubblePreview.replaceChildren();

  const close = document.createElement("button");
  close.type = "button";
  close.className = "bubble-preview-close";
  close.setAttribute("aria-label", "미리보기 닫기");
  close.textContent = "×";
  close.addEventListener("click", bubbleClosePreview);

  const title = document.createElement("h3");
  title.textContent = song.title;

  const artist = document.createElement("p");
  artist.className = "bubble-preview-artist";
  artist.textContent = (song.artist || []).join(", ");

  const meta = document.createElement("p");
  meta.className = "bubble-preview-meta";
  meta.textContent = metaParts.join(" · ");

  const tags = document.createElement("p");
  tags.className = "bubble-preview-meta";
  tags.textContent = (song.tags || []).slice(0, 5).map(t => `#${t}`).join(" ");

  const open = document.createElement("button");
  open.type = "button";
  open.className = "bubble-preview-open";
  open.textContent = "곡 상세 보기";
  open.addEventListener("click", () => showSingleSongDetail(song));

  bubblePreview.append(close, title, artist, meta, tags, open);
  bubblePreview.classList.remove("hidden");
}

function bubbleClosePreview() {
  bubbleSelectedId = null;
  bubblePreview.classList.add("hidden");
  if (bubbleCircleSel) {
    bubbleCircleSel.classed("is-selected", false).classed("is-neighbor", false);
  }
  d3.select(bubbleSvgEl).classed("has-selection", false);
}

// ---------- 진입점 ----------

// script.js의 renderBrowseView()가 버블 탭에서 부릅니다.
// 곡 상세에 갔다가 돌아와도 배치가 그대로 남도록, 처음 한 번만 만듭니다.
function renderBubbleView() {
  if (!songs.length || typeof d3 === "undefined") return;

  if (!bubbleBuilt) {
    const topLanguages = bubbleBuildData();
    bubbleLayout();
    bubbleDraw();
    bubbleDrawLegend(topLanguages);
    bubbleBuilt = true;
  }
}

document.getElementById("bubble-reset-layout")?.addEventListener("click", () => {
  if (!bubbleBuilt) return;
  bubbleClosePreview();
  bubbleLayout();
  bubbleDraw();
});

document.getElementById("bubble-reset-zoom")?.addEventListener("click", () => {
  if (!bubbleBuilt) return;
  d3.select(bubbleSvgEl).transition().duration(300).call(bubbleZoom.transform, d3.zoomIdentity);
});
