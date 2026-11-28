const PAGE = 50;
const FILTER_IDS = ["q", "company", "location", "source", "workplace", "country", "sector", "posted", "cutoff"];
const state = {
  jobs: [],
  stats: null,
  page: 1,
  filtered: [],
  connections: null,
  positions: [],
  highlighted: null,
};

const FX_TO_USD = {
  USD: 1, EUR: 1.08, GBP: 1.27, CAD: 0.72, AUD: 0.66, CHF: 1.13, SGD: 0.75,
  INR: 0.012, JPY: 0.0066, CNY: 0.14, HKD: 0.13, SEK: 0.095, NOK: 0.092,
  DKK: 0.145, PLN: 0.25, MXN: 0.05, BRL: 0.18, NZD: 0.59, KRW: 0.00072,
  AED: 0.27, ILS: 0.27, ZAR: 0.055, TWD: 0.031,
};
const PERIOD_MULT = { year: 1, month: 12, week: 52, day: 260, hour: 2080 };

const $ = (id) => document.getElementById(id);

function money(job) {
  const fmt = (value) => new Intl.NumberFormat("en", { maximumFractionDigits: 0 }).format(value);
  if (job._payEstimated && job._annual != null) {
    return `USD ${fmt(job._annual)}/year`;
  }
  if (job.pay_min == null && job.pay_max == null) return "";
  const cur = job.pay_currency || "";
  const low = job.pay_min != null ? fmt(job.pay_min) : "";
  const high = job.pay_max != null ? fmt(job.pay_max) : "";
  const range = low && high && low !== high ? `${low}–${high}` : low || high;
  const period = job.pay_period ? `/${job.pay_period}` : "";
  return `${cur} ${range}${period}`.trim();
}

function annualUsd(job) {
  const currency = (job.pay_currency || "USD").toUpperCase();
  const fx = FX_TO_USD[currency];
  if (!fx) return null;
  let low = job.pay_min;
  let high = job.pay_max;
  if (low == null && high == null) return null;
  if (low == null) low = high;
  if (high == null) high = low;
  const mid = (Number(low) + Number(high)) / 2;
  if (!Number.isFinite(mid) || mid <= 0) return null;
  const period = job.pay_period || "year";
  let annual = mid * (PERIOD_MULT[period] || 1) * fx;
  if ((period === "year" || !job.pay_period) && mid < 500) annual = mid * 2080 * fx;
  if (annual < 15000 || annual > 2000000) return null;
  return annual;
}

function roleParts(title) {
  const text = (title || "").toLowerCase();
  let seniority = "mid";
  if (/\b(intern|internship)\b/.test(text)) seniority = "intern";
  else if (/\b(junior|jr\.?)\b/.test(text)) seniority = "junior";
  else if (/\b(staff|principal)\b/.test(text)) seniority = "staff";
  else if (/\b(senior|sr\.?|lead)\b/.test(text)) seniority = "senior";
  else if (/\b(director|head)\b/.test(text)) seniority = "director";
  else if (/\b(vp|vice president|svp|evp)\b/.test(text)) seniority = "vp";
  else if (/\b(chief|ceo|cfo|cto|ciso|cmo)\b/.test(text)) seniority = "exec";
  const functions = [
    ["engineering", /\b(engineer|developer|software|sre|devops|frontend|backend)\b/],
    ["data", /\b(data|analyst|analytics|scientist|machine learning|\bml\b)\b/],
    ["product", /\b(product manager|\bproduct\b)\b/],
    ["design", /\b(design|ux|ui)\b/],
    ["sales", /\b(sales|account executive|business development)\b/],
    ["marketing", /\b(marketing|growth|brand|communications)\b/],
    ["finance", /\b(finance|accountant|accounting|controller)\b/],
    ["legal", /\b(legal|counsel|attorney|compliance)\b/],
    ["people", /\b(recruiter|recruiting|human resources|\bhr\b|talent)\b/],
    ["operations", /\b(operations|program manager|project manager)\b/],
  ];
  let fn = "general";
  for (const [name, pattern] of functions) {
    if (pattern.test(text)) {
      fn = name;
      break;
    }
  }
  return { seniority, fn };
}

function median(values) {
  const arr = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function annotatePay(jobs) {
  const buckets = new Map();
  const add = (key, value) => {
    let list = buckets.get(key);
    if (!list) buckets.set(key, (list = []));
    list.push(value);
  };
  for (const job of jobs) {
    const annual = annualUsd(job);
    job._annual = annual;
    job._payEstimated = false;
    if (annual == null) continue;
    const role = roleParts(job.title);
    const sector = job.sector || "other";
    add(`${sector}|${role.seniority}|${role.fn}`, annual);
    add(`${sector}|${role.fn}`, annual);
    add(`${role.seniority}|${role.fn}`, annual);
  }
  const medians = new Map();
  for (const [key, list] of buckets) {
    if (list.length >= 8) medians.set(key, median(list));
  }
  for (const job of jobs) {
    if (job._annual != null) continue;
    const role = roleParts(job.title);
    const sector = job.sector || "other";
    const estimate =
      medians.get(`${sector}|${role.seniority}|${role.fn}`) ??
      medians.get(`${sector}|${role.fn}`) ??
      medians.get(`${role.seniority}|${role.fn}`) ??
      null;
    if (estimate != null) {
      job._annual = estimate;
      job._payEstimated = true;
    }
  }
}

function placeOf(job) {
  const raw = job.location || [job.city, job.region].filter(Boolean).join(", ");
  if (!raw) return job.country || "";
  if (job.country && !raw.toLowerCase().includes(String(job.country).toLowerCase())) {
    return `${raw} · ${job.country}`;
  }
  return raw;
}

function workplaceLabel(job) {
  if (job.workplace === "remote") return "Remote";
  if (job.workplace === "hybrid") return "Hybrid";
  return "";
}

function latestPostedDay(jobs) {
  let latest = "";
  for (const job of jobs) {
    const day = (job.posted_at || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day > latest) latest = day;
  }
  return latest;
}

function priorBusinessDayISO(now = new Date()) {
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const [year, month, day] = formatted.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() - 1);
  while (date.getUTCDay() === 0 || date.getUTCDay() === 6) {
    date.setUTCDate(date.getUTCDate() - 1);
  }
  return date.toISOString().slice(0, 10);
}

function applyDefaultFilters() {
  $("q").value = "";
  $("company").value = "";
  $("location").value = "New York City";
  $("source").value = "";
  $("workplace").value = "";
  $("country").value = "United States";
  $("sector").value = "";
  $("cutoff").value = "";
  const prior = priorBusinessDayISO();
  const latest = latestPostedDay(state.jobs);
  state.postedFallback = "";
  state.postedFallbackDate = "";
  if (latest && latest < prior) {
    $("posted").value = latest;
    state.postedFallbackDate = latest;
    state.postedFallback = `No postings are dated on or after ${prior}, the previous business day. Showing jobs posted on or after ${latest}, the latest date in this snapshot.`;
  } else {
    $("posted").value = prior;
  }
}

function readFilters() {
  const params = new URLSearchParams(location.search);
  for (const id of FILTER_IDS) {
    if (params.has(id)) $(id).value = params.get(id);
  }
}

function writeFilters() {
  const params = new URLSearchParams();
  for (const id of FILTER_IDS) {
    if ($(id).value) params.set(id, $(id).value);
  }
  const next = params.toString();
  history.replaceState(null, "", next ? `?${next}` : location.pathname);
}

function applyFilters() {
  const q = $("q").value.trim().toLowerCase();
  const company = $("company").value.trim().toLowerCase();
  const locationQuery = $("location").value.trim().toLowerCase();
  const source = $("source").value;
  const workplace = $("workplace").value;
  const country = $("country").value;
  const sector = $("sector").value;
  const posted = $("posted").value;
  const cutoff = Number($("cutoff").value);
  state.filtered = state.jobs.filter((job) => {
    if (company && !(job.company || "").toLowerCase().includes(company)) return false;
    if (locationQuery) {
      const place = `${job.location || ""} ${job.city || ""} ${job.region || ""}`.toLowerCase();
      if (!place.includes(locationQuery)) return false;
    }
    if (source && !(job.sources || []).includes(source)) return false;
    if (workplace && job.workplace !== workplace) return false;
    if (country && job.country !== country) return false;
    if (sector && (job.sector || "other") !== sector) return false;
    if (posted && (!job.posted_at || job.posted_at < posted)) return false;
    if (cutoff) {
      if (job._annual == null || job._annual < cutoff) return false;
    }
    if (q) {
      const blob = `${job.title || ""} ${job.company || ""} ${job.department || ""}`.toLowerCase();
      if (!blob.includes(q)) return false;
    }
    return true;
  });
  state.filtered.sort((a, b) => {
    const av = a._annual == null ? -Infinity : a._annual;
    const bv = b._annual == null ? -Infinity : b._annual;
    return bv - av;
  });
  state.page = 1;
  const note = $("posted-note");
  if (note) {
    note.textContent =
      state.postedFallback && $("posted").value === state.postedFallbackDate ? state.postedFallback : "";
  }
  writeFilters();
  renderRows();
}

function renderStats() {
  const stats = state.stats;
  const cards = [
    ["open_jobs", "Open jobs"],
    ["companies", "Companies"],
    ["countries", "Countries"],
    ["open_postings", "Open postings"],
  ];
  $("stats").innerHTML = cards
    .map(
      ([key, label]) =>
        `<article class="stat"><b>${(stats[key] || 0).toLocaleString()}</b><span>${label}</span></article>`
    )
    .join("");
  const sources = stats.postings_by_source || {};
  $("sources").innerHTML = Object.entries(sources)
    .map(([name, count]) => `<span class="chip"><strong>${count.toLocaleString()}</strong> ${name}</span>`)
    .join("");
  const when = stats.generated_at ? new Date(stats.generated_at).toUTCString() : "";
  const notable = stats.notable || {};
  $("generated").textContent = [
    when && `Updated ${when}`,
    notable.kalshi != null && `Kalshi ${notable.kalshi}`,
    notable.polymarket != null && `Polymarket ${notable.polymarket}`,
  ]
    .filter(Boolean)
    .join(" · ");

  for (const id of ["source", "country", "sector"]) {
    $(id).querySelectorAll("option:not(:first-child)").forEach((option) => option.remove());
  }
  const sourceSelect = $("source");
  for (const name of Object.keys(sources)) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    sourceSelect.appendChild(option);
  }
  const countries = new Set();
  const sectors = new Set();
  for (const job of state.jobs) {
    if (job.country) countries.add(job.country);
    sectors.add(job.sector || "other");
  }
  for (const name of [...countries].sort()) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    $("country").appendChild(option);
  }
  for (const name of [...sectors].sort()) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    $("sector").appendChild(option);
  }
}

function renderRows() {
  const start = (state.page - 1) * PAGE;
  const slice = state.filtered.slice(start, start + PAGE);
  $("match").textContent = `${state.filtered.length.toLocaleString()} matching jobs`;
  $("rows").innerHTML = slice
    .map((job, index) => {
      const place = placeOf(job);
      const tag = workplaceLabel(job);
      const sources = (job.sources || []).join(", ");
      const pay = money(job);
      const est = job._payEstimated && pay ? `<span class="est">Estimate</span>` : "";
      return `<tr data-i="${start + index}" class="${state.highlighted === job ? "selected" : ""}">
        <td class="company">${escapeHtml(job.company || "")}</td>
        <td>${escapeHtml(job.title || "")}${tag ? `<span class="tag">${tag}</span>` : ""}</td>
        <td class="muted">${escapeHtml(place)}</td>
        <td class="pay">${escapeHtml(pay)}${est}</td>
        <td class="when">${escapeHtml(job.posted_at || "")}</td>
        <td class="src">${escapeHtml(sources)}</td>
        <td><a class="apply" href="${escapeAttr(job.apply_url || "#")}" target="_blank" rel="noopener">Apply</a></td>
      </tr>`;
    })
    .join("");
  const pages = Math.max(1, Math.ceil(state.filtered.length / PAGE));
  $("pager").innerHTML = `
    <button type="button" id="prev" ${state.page <= 1 ? "disabled" : ""}>Previous</button>
    <span>Page ${state.page} of ${pages}</span>
    <button type="button" id="next" ${state.page >= pages ? "disabled" : ""}>Next</button>`;
  $("prev").onclick = () => {
    state.page -= 1;
    renderRows();
  };
  $("next").onclick = () => {
    state.page += 1;
    renderRows();
  };
  document.querySelectorAll("#rows tr").forEach((row) => {
    row.addEventListener("click", (event) => {
      if (event.target.closest("a")) return;
      const index = Number(row.dataset.i);
      const job = state.filtered[index];
      state.highlighted = job;
      showNetwork(job);
      renderRows();
    });
  });
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function escapeAttr(value) {
  return escapeHtml(value).replaceAll("'", "&#39;");
}

function normCompany(value) {
  return (value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(inc|llc|ltd|limited|corp|corporation|co|company|gmbh|plc)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function companiesMatch(a, b) {
  const left = normCompany(a);
  const right = normCompany(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length < 4 || right.length < 4) return false;
  return left.startsWith(right) || right.startsWith(left);
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") cell += ch;
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  if (!rows.length) return [];
  const header = rows.shift().map((item) => item.trim());
  return rows
    .filter((items) => items.some((item) => item && item.trim()))
    .map((items) => {
      const record = {};
      header.forEach((key, index) => {
        record[key] = items[index] || "";
      });
      return record;
    });
}

function parseLooseDate(value) {
  if (!value) return null;
  const trimmed = value.trim();
  const named = trimmed.match(/^([A-Za-z]+)\s+(\d{4})$/);
  if (named) {
    const parsed = new Date(`${named[1]} 1, ${named[2]}`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (/^\d{4}$/.test(trimmed)) return new Date(`${trimmed}-01-01`);
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function overlapMonths(startA, endA, startB, endB) {
  if (!startA || !startB) return 0;
  const start = Math.max(startA.getTime(), startB.getTime());
  const end = Math.min((endA || new Date()).getTime(), (endB || new Date()).getTime());
  if (end <= start) return 0;
  return Math.round((end - start) / (1000 * 60 * 60 * 24 * 30.44));
}

function titleSimilarity(a, b) {
  const tokens = (value) =>
    new Set(
      (value || "")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length > 2)
    );
  const left = tokens(a);
  const right = tokens(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / Math.max(left.size, right.size);
}

function field(record, names) {
  for (const name of names) {
    if (record[name]) return record[name];
  }
  return "";
}

function loadConnections(records) {
  state.connections = records
    .map((record) => ({
      name: `${field(record, ["First Name"])} ${field(record, ["Last Name"])}`.trim(),
      company: field(record, ["Company", "Company Name"]),
      position: field(record, ["Position", "Title"]),
      start: parseLooseDate(field(record, ["Started On", "Start Date"])),
      end: parseLooseDate(field(record, ["Finished On", "End Date"])),
    }))
    .filter((person) => person.name && person.company);
  $("li-status").textContent = `${state.connections.length.toLocaleString()} connections imported. Select a job to see the two strongest matches at that company.`;
}

function loadPositions(records) {
  state.positions = records
    .map((record) => ({
      company: field(record, ["Company Name", "Company"]),
      title: field(record, ["Title", "Position"]),
      start: parseLooseDate(field(record, ["Started On", "Start Date"])),
      end: parseLooseDate(field(record, ["Finished On", "End Date"])),
    }))
    .filter((role) => role.company && role.start);
}

function rankConnections(job) {
  if (!state.connections) return { people: [], dated: false };
  const matches = state.connections.filter((person) => companiesMatch(person.company, job.company));
  const dated = matches.some((person) => person.start);
  const ranked = matches
    .map((person) => {
      let months = 0;
      if (person.start && state.positions.length) {
        for (const role of state.positions) {
          if (!companiesMatch(role.company, person.company) && !companiesMatch(role.company, job.company)) continue;
          months += overlapMonths(role.start, role.end, person.start, person.end);
        }
      }
      return { person, months, similarity: titleSimilarity(person.position, job.title) };
    })
    .sort((a, b) => b.months - a.months || b.similarity - a.similarity || a.person.name.localeCompare(b.person.name));
  return { people: ranked.slice(0, 2), dated };
}

function showNetwork(job) {
  const box = $("network");
  if (!state.connections) {
    box.innerHTML = `<p class="network-card">Selected <strong>${escapeHtml(job.company || "")}</strong>. Connect LinkedIn above to see two people from your export who list this company.</p>`;
    return;
  }
  const { people, dated } = rankConnections(job);
  if (!people.length) {
    box.innerHTML = `<p class="network-card">No imported connection currently lists <strong>${escapeHtml(job.company || "")}</strong>.</p>`;
    return;
  }
  const note = dated
    ? "Ranked by months your employment dates overlapped."
    : "The connections file has no employment dates, so this is not a measured overlap. The two names are the closest current titles at this company.";
  box.innerHTML = `<div class="network-card"><h2>At ${escapeHtml(job.company || "")}</h2><p>${note}</p><ol>${people
    .map((item) => {
      const detail = item.months
        ? `${item.months} months of dated overlap`
        : "no dated overlap in the file";
      return `<li><strong>${escapeHtml(item.person.name)}</strong>, ${escapeHtml(item.person.position || "role not listed")} · ${detail}</li>`;
    })
    .join("")}</ol></div>`;
}

async function readFile(input) {
  const file = input.files && input.files[0];
  if (!file) return "";
  return file.text();
}

function wireLinkedIn() {
  $("li-yes").onclick = () => {
    $("li-upload").hidden = false;
    $("li-status").textContent = "Import stays in this browser. Choose Connections.csv, and Positions.csv if you have it.";
  };
  $("li-no").onclick = () => {
    $("linkedin").hidden = true;
  };
  $("li-connections").addEventListener("change", async (event) => {
    const text = await readFile(event.target);
    if (!text) return;
    loadConnections(parseCsv(text));
    if (state.highlighted) showNetwork(state.highlighted);
  });
  $("li-positions").addEventListener("change", async (event) => {
    const text = await readFile(event.target);
    if (!text) return;
    loadPositions(parseCsv(text));
    $("li-status").textContent = `${state.positions.length.toLocaleString()} of your roles loaded for overlap dates.`;
    if (state.highlighted) showNetwork(state.highlighted);
  });
}

async function main() {
  const statsRes = await fetch("data/stats.json");
  if (!statsRes.ok) {
    $("generated").textContent = "Dashboard data is not built yet. Run python3 -m jobdir run.";
    return;
  }
  state.stats = await statsRes.json();
  renderStats();
  const shards = state.stats.shards || [];
  const parts = await Promise.all(shards.map((path) => fetch(path).then((res) => res.json())));
  state.jobs = parts.flatMap((part) => part.jobs || []);
  annotatePay(state.jobs);
  renderStats();
  applyDefaultFilters();
  readFilters();
  applyFilters();
  let timer = 0;
  for (const id of ["q", "company", "location", "cutoff"]) {
    $(id).addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(applyFilters, 120);
    });
  }
  for (const id of ["source", "workplace", "country", "sector", "posted"]) {
    $(id).addEventListener("change", applyFilters);
  }
  $("clear").onclick = () => {
    applyDefaultFilters();
    applyFilters();
  };
  wireLinkedIn();
}

main();
