import { useState, useCallback } from "react";

// ─── CONSTANTS ────────────────────────────────────────────────────────────────
const REHAB_COSTS = {
  light:  { label: "Light (Cosmetic)",  low: 15, high: 30,  desc: "Paint, flooring, fixtures" },
  medium: { label: "Medium (Moderate)", low: 35, high: 65,  desc: "Kitchen, baths, systems" },
  heavy:  { label: "Heavy (Full Gut)",  low: 70, high: 120, desc: "Structural + full remodel" },
};
const BASE_RENT_PER_SQFT = { 1: 1.55, 2: 1.35, 3: 1.20, 4: 1.05, 5: 0.95 };
const STREETS = ["Maple Ave","Oak Dr","Pine St","Elm Blvd","Cedar Ln","Birch Ct",
  "Walnut Way","Cherry Rd","Willow Pl","Spruce St","Magnolia Dr","Hickory Ln",
  "Dogwood Ct","Sycamore Blvd","Pecan St","Azalea Way","Rosewood Dr","Juniper Ct"];

// ─── SOLD COMP GENERATOR ─────────────────────────────────────────────────────
// Generates realistic recently-sold comparables for a given property.
// In production replace generateSoldComps() with a real API call:
//   Rentcast:  GET /v1/avm/value?address=...  (returns comps array with soldDate, salePrice)
//   Attom:     GET /property/saleshistory
//   RapidAPI:  zillow-com1 comps endpoint

// Seeded pseudo-random that produces DIFFERENT values per call (uses a mutable counter)
function makeRng(seed1, seed2) {
  let state = Math.abs((seed1 * 1013904223 + seed2 * 1664525 + 999999) % 2147483647) + 1;
  return (min, max) => {
    state = (state * 1664525 + 1013904223) % 2147483647;
    return min + (state / 2147483647) * (max - min);
  };
}

function generateSoldComps(prop, zip, marketMultiplier) {
  const zipSeed = zip.split("").reduce((a, c) => a + c.charCodeAt(0), 0);
  const propSeed = prop.id.split("").reduce((a, c) => a + c.charCodeAt(0), 0);
  const rng = makeRng(zipSeed, propSeed);

  const today = new Date();
  const numComps = 4 + Math.floor(rng(0, 5));  // 4–8 comps
  const comps = [];

  // Fully-updated market PSF for this zip (what a renovated home sells for)
  // This is what ARV represents — the comp PSFs get adjusted UP to this baseline
  const fullyUpdatedPSF = (prop.zestimate / prop.sqft) * (1 + rng(0.05, 0.18));

  for (let i = 0; i < numComps; i++) {
    const sqftVariance = rng(-0.18, 0.18);
    const compSqft = Math.round(prop.sqft * (1 + sqftVariance) / 10) * 10;
    const compBeds = Math.max(1, prop.beds + (i % 3 === 0 ? (i % 2 === 0 ? 1 : -1) : 0));
    const compBaths = Math.max(1, prop.baths + (i % 4 === 0 ? 0.5 : 0));

    // Sold date: within last 12 months
    const daysAgo = Math.round(rng(14, 365));
    const soldDate = new Date(today);
    soldDate.setDate(soldDate.getDate() - daysAgo);

    // Each comp sold at its own condition discount off the fully-updated market PSF
    // updated comps sell near full market; distressed comps sell at a discount
    const conditions = ["updated","updated","average","average","needs-tlc","fixer"];
    const condition = conditions[i % conditions.length];
    // conditionFactor: fraction of fully-updated PSF this comp actually sold for
    const conditionFactor = condition === "updated" ? rng(0.97, 1.04)
      : condition === "average" ? rng(0.90, 0.97)
      : condition === "needs-tlc" ? rng(0.80, 0.90)
      : rng(0.70, 0.82); // fixer

    const compPSF = fullyUpdatedPSF * conditionFactor * (daysAgo > 180 ? 0.98 : 1.0);
    const salePrice = Math.round(compSqft * compPSF / 1000) * 1000;

    const domBeforeSale = Math.round(rng(3, 75));
    const listVariance = rng(-0.03, 0.05);
    const listPrice = Math.round(salePrice / (1 + listVariance) / 1000) * 1000;
    const saleToList = (salePrice - listPrice) / listPrice * 100;

    // conditionAdj stored so ARV engine can normalize each comp UP to fully-updated baseline
    // ARV adjusted PSF = comp PSF / conditionFactor  →  gives us the "as-if-updated" value
    comps.push({
      id: `comp-${prop.id}-${i}`,
      address: `${Math.round(rng(100, 9900))} ${STREETS[(prop.id.length + i * 3) % STREETS.length]}, ${zip}`,
      sqft: compSqft,
      beds: compBeds,
      baths: compBaths,
      salePrice,
      listPrice,
      pricePerSqft: Math.round(salePrice / compSqft),
      soldDate: soldDate.toISOString().split("T")[0],
      daysAgo,
      domBeforeSale,
      saleToList,
      condition,
      conditionAdj: conditionFactor,
      recencyWeight: daysAgo < 90 ? 1.0 : daysAgo < 180 ? 0.85 : 0.70,
      yearBuilt: prop.yearBuilt + Math.round(rng(-8, 8)),
    });
  }

  // Sort by recency (most recent first)
  return comps.sort((a, b) => a.daysAgo - b.daysAgo);
}

// ─── ARV ENGINE (from sold comps) ────────────────────────────────────────────
// Weighted average of sold comp PSF × subject sqft, adjusted for condition delta
function calcARVFromComps(prop, soldComps) {
  if (!soldComps.length) return { arv: prop.zestimate, arvPerSqft: Math.round(prop.zestimate / prop.sqft), compConfidence: 0, arvMethod: "zestimate-fallback" };

  // Weight each comp by recency and sqft closeness
  let weightedPSFSum = 0, totalWeight = 0;
  soldComps.forEach(c => {
    const sqftProximity = 1 - Math.abs(c.sqft - prop.sqft) / prop.sqft;
    const weight = c.recencyWeight * Math.max(0.3, sqftProximity);
    // Adjust comp PSF to "as-if-updated" using condition factor
    const adjustedPSF = c.pricePerSqft / c.conditionAdj;
    weightedPSFSum += adjustedPSF * weight;
    totalWeight += weight;
  });

  const arvPSF = weightedPSFSum / totalWeight;
  const arv = Math.round(arvPSF * prop.sqft / 1000) * 1000;

  // Confidence: based on # of comps, recency, and sqft variance
  const recentComps = soldComps.filter(c => c.daysAgo < 120).length;
  const avgVariance = soldComps.reduce((s, c) => s + Math.abs(c.sqft - prop.sqft) / prop.sqft, 0) / soldComps.length;
  let confidence = Math.min(98, Math.round(
    (recentComps / soldComps.length) * 40 +
    (soldComps.length >= 5 ? 30 : soldComps.length * 6) +
    Math.max(0, 30 - avgVariance * 100)
  ));

  return {
    arv,
    arvPerSqft: Math.round(arv / prop.sqft),
    compConfidence: confidence,
    arvMethod: "sold-comps",
    avgSoldPSF: Math.round(arvPSF),
    recentComps,
  };
}

// ─── MAIN DATA ENGINE ─────────────────────────────────────────────────────────
function generateMockListings(zip) {
  const zipSeed = zip.split("").reduce((a, c) => a + c.charCodeAt(0), 0);
  const rng = makeRng(zipSeed, 42);
  const marketMultiplier = 0.75 + rng(0, 0.55); // 0.75–1.30 market strength

  const conditions = ["needs-tlc","needs-tlc","average","average","average","updated","updated","fixer"];
  const listings = [];

  for (let i = 0; i < 22; i++) {
    const sqft = Math.round(800 + rng(0, 2400));
    const beds = Math.min(5, Math.max(2, Math.round(rng(2, 5))));
    const baths = Math.min(beds, Math.max(1, Math.round(rng(1, 4) * 2) / 2));
    const yearBuilt = Math.round(rng(1950, 2018));
    const age = 2025 - yearBuilt;
    const basePSF = (120 + rng(0, 120)) * marketMultiplier;
    const zestimate = Math.round(sqft * basePSF / 1000) * 1000;
    // Mix of deals: some genuinely underpriced, most at/near market, a few overpriced
    const discountTier = rng(0, 1);
    const discount = discountTier < 0.20 ? rng(15, 32)   // 20% are great deals
      : discountTier < 0.45 ? rng(6, 15)                  // 25% are decent deals
      : discountTier < 0.70 ? rng(-3, 6)                  // 25% near market
      : rng(-12, -3);                                      // 30% overpriced
    const listPrice = Math.max(50000, Math.round(zestimate * (1 - discount / 100) / 1000) * 1000);
    const daysOnMarket = Math.round(rng(1, 95));
    const condition = conditions[i % conditions.length];
    const rentBase = sqft * (BASE_RENT_PER_SQFT[beds] || 1.0) * marketMultiplier;
    const marketRent = Math.round((rentBase * (0.85 + rng(0, 0.30))) / 25) * 25;

    const prop = {
      id: `prop-${zip}-${i}`,
      address: `${Math.round(100 + rng(0, 9800))} ${STREETS[i % STREETS.length]}, ${zip}`,
      listPrice,
      zestimate,
      sqft,
      beds,
      baths,
      yearBuilt,
      age,
      daysOnMarket,
      condition,
      marketRent,
      pricePerSqft: Math.round(listPrice / sqft),
      zestimatePerSqft: Math.round(zestimate / sqft),
      status: daysOnMarket > 65 ? "Price Reduced" : daysOnMarket < 7 ? "Just Listed" : "Active",
      lotSize: Math.round(3500 + rng(0, 12000)),
      marketMultiplier,
    };

    // Generate sold comps for this listing
    const soldComps = generateSoldComps(prop, zip, marketMultiplier);
    const { arv, arvPerSqft, compConfidence, avgSoldPSF, recentComps, arvMethod } = calcARVFromComps(prop, soldComps);

    listings.push({ ...prop, arv, arvPerSqft, compConfidence, avgSoldPSF, recentComps, arvMethod, soldComps });
  }
  return listings;
}

async function fetchProperties(zip) {
  // ── REAL API: Rentcast sold comps ──────────────────────────────────────────
  // const res = await fetch(
  //   `https://api.rentcast.io/v1/avm/value?address=${encodeURIComponent(zip)}&propertyType=Single+Family`,
  //   { headers: { "X-Api-Key": YOUR_KEY } }
  // );
  // const data = await res.json();
  // soldComps come in data.comparables[] with soldDate, salePrice, squareFootage, bedrooms, bathrooms
  // ──────────────────────────────────────────────────────────────────────────
  await new Promise(r => setTimeout(r, 1400));
  return generateMockListings(zip);
}

// ─── FINANCIAL CALCULATORS ────────────────────────────────────────────────────
function calcRehabCost(prop, level) {
  const { low, high } = REHAB_COSTS[level];
  const ageFactor = prop.age > 50 ? 1.25 : prop.age > 30 ? 1.1 : 1.0;
  return Math.round(prop.sqft * ((low + high) / 2) * ageFactor / 1000) * 1000;
}

function calcFlipAnalysis(prop, rehabLevel, holdMonths = 6) {
  const rehab = calcRehabCost(prop, rehabLevel);
  const { arv, compConfidence } = prop;
  const purchase = prop.listPrice;
  const buyCosts = Math.round(purchase * 0.03);
  const sellCosts = Math.round(arv * 0.08);
  const holdingCosts = Math.round(purchase * 0.007 * holdMonths);
  const financingCosts = Math.round(purchase * 0.01 * holdMonths);
  const totalInvested = purchase + rehab + buyCosts + holdingCosts + financingCosts;
  const grossProfit = arv - totalInvested - sellCosts;
  const roi = (grossProfit / totalInvested) * 100;
  const annualizedRoi = roi * (12 / holdMonths);
  const maxBuy70 = Math.round(arv * 0.7 - rehab);
  const passes70Rule = purchase <= maxBuy70;

  let flipScore = 50;
  if (grossProfit > 0) flipScore += 20;
  if (roi > 15) flipScore += 15;
  if (roi > 25) flipScore += 10;
  if (passes70Rule) flipScore += 15;
  if (grossProfit > 30000) flipScore += 5;
  if (grossProfit > 60000) flipScore += 5;
  // Confidence-adjust: lower score if comps are weak
  if (compConfidence < 50) flipScore = Math.round(flipScore * 0.85);
  flipScore = Math.max(5, Math.min(99, Math.round(flipScore)));

  return { rehab, arv, purchase, buyCosts, sellCosts, holdingCosts, financingCosts,
    totalInvested, grossProfit, roi, annualizedRoi, maxBuy70, passes70Rule, flipScore, holdMonths };
}

function calcHoldAnalysis(prop, rehabLevel, downPct = 25, rate = 7.5, loanYears = 30) {
  const rehab = calcRehabCost(prop, rehabLevel);
  const purchase = prop.listPrice;
  const monthlyRent = prop.marketRent;
  const downPayment = Math.round(purchase * (downPct / 100));
  const loanAmount = purchase - downPayment;
  const mr = (rate / 100) / 12;
  const n = loanYears * 12;
  const mortgage = loanAmount > 0 ? Math.round(loanAmount * (mr * Math.pow(1 + mr, n)) / (Math.pow(1 + mr, n) - 1)) : 0;
  const propertyTax = Math.round(purchase * 0.012 / 12);
  const insurance = Math.round(purchase * 0.005 / 12);
  const maintenance = Math.round(monthlyRent * 0.08);
  const vacancy = Math.round(monthlyRent * 0.07);
  const mgmtFee = Math.round(monthlyRent * 0.08);
  const totalExpenses = propertyTax + insurance + maintenance + vacancy + mgmtFee;
  const noi = monthlyRent - totalExpenses;
  const cashFlow = noi - mortgage;
  const annualCashFlow = cashFlow * 12;
  const closingCosts = Math.round(purchase * 0.03);
  const totalCashIn = downPayment + rehab + closingCosts;
  const cocReturn = totalCashIn > 0 ? (annualCashFlow / totalCashIn) * 100 : 0;
  const capRate = (noi * 12 / purchase) * 100;
  const grm = purchase / (monthlyRent * 12);
  const rentToPrice = (monthlyRent / purchase) * 100;
  let holdScore = 50;
  if (cashFlow > 0) holdScore += 20;
  if (cashFlow > 200) holdScore += 10;
  if (cashFlow > 400) holdScore += 5;
  if (cocReturn > 8) holdScore += 10;
  if (cocReturn > 12) holdScore += 5;
  if (capRate > 6) holdScore += 8;
  if (rentToPrice >= 0.8) holdScore += 5;
  if (rentToPrice >= 1.0) holdScore += 7;
  holdScore = Math.max(5, Math.min(99, Math.round(holdScore)));
  return { rehab, purchase, downPayment, loanAmount, mortgage, monthlyRent,
    propertyTax, insurance, maintenance, vacancy, mgmtFee,
    totalExpenses, noi, cashFlow, annualCashFlow,
    totalCashIn, cocReturn, capRate, grm, rentToPrice,
    holdScore, downPct, rate, loanYears, closingCosts };
}

function calcDealScore(prop) {
  const { arv, listPrice, compConfidence } = prop;
  const equityPct = ((arv - listPrice) / arv) * 100;
  const zDiff = (prop.zestimate - listPrice) / (prop.zestimate || 1);
  let score = 50 + equityPct * 1.5 + zDiff * 40;
  if (prop.daysOnMarket > 60) score += 10;
  if (prop.status === "Price Reduced") score += 8;
  if (compConfidence > 70) score += 5;  // bonus for solid comps
  if (compConfidence < 40) score -= 8;  // penalty for weak comps
  score = Math.max(5, Math.min(99, Math.round(score)));
  let label, color;
  if (score >= 80) { label = "🔥 Hot Deal"; color = "#ff6b35"; }
  else if (score >= 65) { label = "✓ Good Value"; color = "#2ecc71"; }
  else if (score >= 45) { label = "≈ Fair Market"; color = "#f39c12"; }
  else { label = "↑ Overpriced"; color = "#e74c3c"; }
  return { score, label, color };
}

// ─── SMALL UI COMPONENTS ──────────────────────────────────────────────────────
function ScoreRing({ score, color, size = 64 }) {
  const r = size * 0.38, cx = size / 2, cy = size / 2;
  const circ = 2 * Math.PI * r;
  const dash = (score / 100) * circ;
  return (
    <svg width={size} height={size} style={{ transform: "rotate(-90deg)", flexShrink: 0 }}>
      <circle cx={cx} cy={cy} r={r} fill="none" stroke="#1a1a2e" strokeWidth="4" />
      <circle cx={cx} cy={cy} r={r} fill="none" stroke={color} strokeWidth="4"
        strokeDasharray={`${dash} ${circ}`} strokeLinecap="round"
        style={{ transition: "stroke-dasharray 0.9s ease" }} />
      <text x={cx} y={cy + 5} textAnchor="middle" fill="#e8e4d0"
        style={{ transform: `rotate(90deg) translateX(-${cx}px) translateY(-${cy}px)`, fontSize: `${size * 0.19}px`, fontFamily: "monospace", fontWeight: "700" }}>
        {score}
      </text>
    </svg>
  );
}

function MiniBar({ label, value, max, color, format }) {
  const pct = Math.min(100, Math.max(0, Math.abs(value) / Math.abs(max) * 100));
  const display = format === "$" ? `$${Math.round(value).toLocaleString()}` :
    format === "%" ? `${value.toFixed(1)}%` : String(value);
  return (
    <div style={{ marginBottom: "8px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "3px" }}>
        <span style={{ color: "#555", fontSize: "9px", letterSpacing: "1px" }}>{label}</span>
        <span style={{ color, fontSize: "10px", fontFamily: "monospace", fontWeight: "700" }}>{display}</span>
      </div>
      <div style={{ background: "#1a1a2e", borderRadius: "2px", height: "3px" }}>
        <div style={{ background: color, width: `${pct}%`, height: "100%", borderRadius: "2px", transition: "width 0.8s ease" }} />
      </div>
    </div>
  );
}

function Pill({ text, color }) {
  return (
    <span style={{ background: `${color}18`, color, border: `1px solid ${color}33`, borderRadius: "3px", padding: "2px 7px", fontSize: "9px", letterSpacing: "1px", fontFamily: "monospace" }}>
      {text}
    </span>
  );
}

function StatBox({ label, value, sub, accent }) {
  return (
    <div style={{ background: "#0d0d1a", borderRadius: "3px", padding: "10px" }}>
      <div style={{ color: "#333", fontSize: "8px", letterSpacing: "1.5px", marginBottom: "4px" }}>{label.toUpperCase()}</div>
      <div style={{ color: accent || "#e8e4d0", fontFamily: "monospace", fontSize: "13px", fontWeight: "700" }}>{value}</div>
      {sub && <div style={{ color: "#3a3a5a", fontSize: "9px", marginTop: "2px" }}>{sub}</div>}
    </div>
  );
}

function ConfidenceBadge({ confidence }) {
  const color = confidence >= 75 ? "#2ecc71" : confidence >= 50 ? "#f39c12" : "#e74c3c";
  const label = confidence >= 75 ? "HIGH" : confidence >= 50 ? "MED" : "LOW";
  return (
    <span style={{ background: `${color}18`, color, border: `1px solid ${color}44`, borderRadius: "3px", padding: "2px 6px", fontSize: "8px", letterSpacing: "1px", fontFamily: "monospace" }}>
      COMP CONF: {label} {confidence}%
    </span>
  );
}

function formatDaysAgo(daysAgo) {
  if (daysAgo < 30) return `${daysAgo}d ago`;
  if (daysAgo < 60) return `~1 mo ago`;
  if (daysAgo < 365) return `${Math.round(daysAgo / 30)}mo ago`;
  return "1yr+ ago";
}

function formatSoldDate(dateStr) {
  const d = new Date(dateStr);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// ─── SOLD COMPS TABLE ─────────────────────────────────────────────────────────
function SoldCompsTable({ prop }) {
  const { soldComps, arv, arvPerSqft, compConfidence, avgSoldPSF, recentComps } = prop;
  const [expanded, setExpanded] = useState(null);

  const avgSalePrice = Math.round(soldComps.reduce((s, c) => s + c.salePrice, 0) / soldComps.length);
  const medianPSF = [...soldComps].sort((a, b) => a.pricePerSqft - b.pricePerSqft)[Math.floor(soldComps.length / 2)]?.pricePerSqft;
  const avgDOM = Math.round(soldComps.reduce((s, c) => s + c.domBeforeSale, 0) / soldComps.length);
  const pctOverAsking = soldComps.filter(c => c.saleToList > 0).length;

  return (
    <div>
      {/* ARV Summary */}
      <div style={{ padding: "14px", background: "#0a0f1a", border: "1px solid #1a2a3a", borderRadius: "4px", marginBottom: "16px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "12px" }}>
          <div>
            <div style={{ color: "#444", fontSize: "8px", letterSpacing: "2px", marginBottom: "4px" }}>ARV FROM SOLD COMPS</div>
            <div style={{ color: "#f39c12", fontFamily: "monospace", fontSize: "24px", fontWeight: "700" }}>
              ${arv.toLocaleString()}
            </div>
            <div style={{ color: "#555", fontSize: "10px", marginTop: "2px" }}>${arvPerSqft}/sqft weighted avg</div>
          </div>
          <div style={{ textAlign: "right" }}>
            <ConfidenceBadge confidence={compConfidence} />
            <div style={{ color: "#444", fontSize: "9px", marginTop: "6px" }}>{soldComps.length} comps · {recentComps} within 120d</div>
          </div>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: "8px" }}>
          {[
            { label: "List Price", value: `$${prop.listPrice.toLocaleString()}`, color: "#e8e4d0" },
            { label: "ARV Est.", value: `$${arv.toLocaleString()}`, color: "#f39c12" },
            { label: "Equity Gap", value: `$${(arv - prop.listPrice).toLocaleString()}`, color: arv > prop.listPrice ? "#2ecc71" : "#e74c3c" },
            { label: "Avg Sold PSF", value: `$${avgSoldPSF}/sf`, color: "#888" },
          ].map(({ label, value, color }) => (
            <div key={label} style={{ background: "#07070f", borderRadius: "3px", padding: "8px" }}>
              <div style={{ color: "#333", fontSize: "8px", letterSpacing: "1px" }}>{label}</div>
              <div style={{ color, fontFamily: "monospace", fontSize: "12px", fontWeight: "700", marginTop: "2px" }}>{value}</div>
            </div>
          ))}
        </div>
      </div>

      {/* Market Pulse */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: "8px", marginBottom: "16px" }}>
        <div style={{ background: "#0d0d1a", borderRadius: "3px", padding: "10px" }}>
          <div style={{ color: "#333", fontSize: "8px", letterSpacing: "1px" }}>AVG SALE PRICE</div>
          <div style={{ color: "#e8e4d0", fontFamily: "monospace", fontSize: "13px", fontWeight: "700", marginTop: "3px" }}>${avgSalePrice.toLocaleString()}</div>
        </div>
        <div style={{ background: "#0d0d1a", borderRadius: "3px", padding: "10px" }}>
          <div style={{ color: "#333", fontSize: "8px", letterSpacing: "1px" }}>MEDIAN PSF</div>
          <div style={{ color: "#e8e4d0", fontFamily: "monospace", fontSize: "13px", fontWeight: "700", marginTop: "3px" }}>${medianPSF}/sf</div>
        </div>
        <div style={{ background: "#0d0d1a", borderRadius: "3px", padding: "10px" }}>
          <div style={{ color: "#333", fontSize: "8px", letterSpacing: "1px" }}>AVG DOM</div>
          <div style={{ color: "#e8e4d0", fontFamily: "monospace", fontSize: "13px", fontWeight: "700", marginTop: "3px" }}>{avgDOM} days</div>
        </div>
        <div style={{ background: "#0d0d1a", borderRadius: "3px", padding: "10px" }}>
          <div style={{ color: "#333", fontSize: "8px", letterSpacing: "1px" }}>OVER ASKING</div>
          <div style={{ color: pctOverAsking / soldComps.length > 0.5 ? "#2ecc71" : "#f39c12", fontFamily: "monospace", fontSize: "13px", fontWeight: "700", marginTop: "3px" }}>
            {pctOverAsking}/{soldComps.length} sales
          </div>
        </div>
        <div style={{ background: "#0d0d1a", borderRadius: "3px", padding: "10px" }}>
          <div style={{ color: "#333", fontSize: "8px", letterSpacing: "1px" }}>RECENT (120d)</div>
          <div style={{ color: recentComps >= 3 ? "#2ecc71" : "#f39c12", fontFamily: "monospace", fontSize: "13px", fontWeight: "700", marginTop: "3px" }}>{recentComps} comps</div>
        </div>
        <div style={{ background: "#0d0d1a", borderRadius: "3px", padding: "10px" }}>
          <div style={{ color: "#333", fontSize: "8px", letterSpacing: "1px" }}>COMP WINDOW</div>
          <div style={{ color: "#888", fontFamily: "monospace", fontSize: "13px", fontWeight: "700", marginTop: "3px" }}>12 months</div>
        </div>
      </div>

      {/* Individual Comps */}
      <div style={{ color: "#333", fontSize: "8px", letterSpacing: "2px", marginBottom: "10px" }}>
        RECENTLY SOLD — {soldComps.length} COMPS
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        {soldComps.map((c, idx) => {
          const isExpanded = expanded === idx;
          const psfVsSubject = c.pricePerSqft - prop.pricePerSqft;
          const recencyColor = c.daysAgo < 90 ? "#2ecc71" : c.daysAgo < 180 ? "#f39c12" : "#888";

          return (
            <div key={c.id}
              onClick={() => setExpanded(isExpanded ? null : idx)}
              style={{
                background: isExpanded ? "#0f0f22" : "#0d0d1a",
                border: `1px solid ${isExpanded ? "#2a2a4a" : "#141428"}`,
                borderLeft: `2px solid ${recencyColor}`,
                borderRadius: "3px",
                padding: "10px 12px",
                cursor: "pointer",
                transition: "all 0.15s",
              }}>
              {/* Collapsed Row */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", gap: "8px", alignItems: "center", marginBottom: "4px" }}>
                    <span style={{ color: recencyColor, fontSize: "8px", fontFamily: "monospace", whiteSpace: "nowrap" }}>
                      {formatDaysAgo(c.daysAgo)}
                    </span>
                    <span style={{ color: "#555", fontSize: "9px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {c.address.split(",")[0]}
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <span style={{ color: "#555", fontSize: "9px" }}>{c.beds}bd/{c.baths}ba</span>
                    <span style={{ color: "#555", fontSize: "9px" }}>{c.sqft.toLocaleString()} sf</span>
                    <span style={{ color: "#444", fontSize: "9px", textTransform: "capitalize" }}>{c.condition}</span>
                  </div>
                </div>
                <div style={{ textAlign: "right", flexShrink: 0 }}>
                  <div style={{ color: "#e8e4d0", fontFamily: "monospace", fontSize: "12px", fontWeight: "700" }}>
                    ${c.salePrice.toLocaleString()}
                  </div>
                  <div style={{ color: psfVsSubject > 0 ? "#2ecc71" : "#e74c3c", fontSize: "9px", fontFamily: "monospace" }}>
                    ${c.pricePerSqft}/sf ({psfVsSubject > 0 ? "+" : ""}{psfVsSubject}/sf vs this)
                  </div>
                </div>
                <div style={{ color: "#333", fontSize: "10px", marginLeft: "8px" }}>{isExpanded ? "▲" : "▼"}</div>
              </div>

              {/* Expanded Detail */}
              {isExpanded && (
                <div style={{ marginTop: "12px", paddingTop: "12px", borderTop: "1px solid #1a1a2e" }}>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: "8px" }}>
                    {[
                      { label: "Sold Date", value: formatSoldDate(c.soldDate) },
                      { label: "Sale Price", value: `$${c.salePrice.toLocaleString()}` },
                      { label: "List Price", value: `$${c.listPrice.toLocaleString()}` },
                      { label: "Sale/List", value: `${c.saleToList > 0 ? "+" : ""}${c.saleToList.toFixed(1)}%`, accent: c.saleToList > 0 ? "#2ecc71" : "#e74c3c" },
                      { label: "$/sqft", value: `$${c.pricePerSqft}` },
                      { label: "DOM", value: `${c.domBeforeSale} days` },
                      { label: "Sqft", value: c.sqft.toLocaleString() },
                      { label: "Beds/Baths", value: `${c.beds}/${c.baths}` },
                      { label: "Yr Built", value: c.yearBuilt },
                    ].map(({ label, value, accent }) => (
                      <div key={label} style={{ background: "#07070f", borderRadius: "3px", padding: "7px" }}>
                        <div style={{ color: "#333", fontSize: "8px" }}>{label}</div>
                        <div style={{ color: accent || "#888", fontFamily: "monospace", fontSize: "11px", fontWeight: "700", marginTop: "2px" }}>{value}</div>
                      </div>
                    ))}
                  </div>
                  <div style={{ marginTop: "8px", padding: "8px", background: "#07070f", borderRadius: "3px" }}>
                    <div style={{ color: "#333", fontSize: "8px", marginBottom: "4px" }}>COMP WEIGHT IN ARV</div>
                    <div style={{ display: "flex", gap: "16px" }}>
                      <span style={{ color: "#555", fontSize: "9px" }}>Recency: <span style={{ color: recencyColor }}>{(c.recencyWeight * 100).toFixed(0)}%</span></span>
                      <span style={{ color: "#555", fontSize: "9px" }}>Sqft match: <span style={{ color: "#888" }}>{(100 - Math.abs(c.sqft - prop.sqft) / prop.sqft * 100).toFixed(0)}%</span></span>
                      <span style={{ color: "#555", fontSize: "9px" }}>Condition adj: <span style={{ color: "#f39c12" }}>÷{c.conditionAdj.toFixed(2)}</span></span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Links */}
      <div style={{ display: "flex", gap: "8px", marginTop: "16px" }}>
        <a href={`https://www.zillow.com/homes/${encodeURIComponent(prop.address)}_rb/`} target="_blank" rel="noreferrer"
          style={{ flex: 1, background: "#006aff", color: "white", textDecoration: "none", textAlign: "center", padding: "9px", borderRadius: "3px", fontSize: "10px", fontFamily: "monospace", letterSpacing: "1px" }}>
          VIEW ON ZILLOW →
        </a>
        <a href={`https://www.redfin.com/search#location=${encodeURIComponent(prop.address)}`} target="_blank" rel="noreferrer"
          style={{ flex: 1, background: "#cc0000", color: "white", textDecoration: "none", textAlign: "center", padding: "9px", borderRadius: "3px", fontSize: "10px", fontFamily: "monospace", letterSpacing: "1px" }}>
          VIEW ON REDFIN →
        </a>
      </div>
    </div>
  );
}

// ─── PROPERTY CARD ────────────────────────────────────────────────────────────
function PropertyCard({ prop, onSelect, selected, rehabLevel }) {
  const { score, label, color } = calcDealScore(prop);
  const flip = calcFlipAnalysis(prop, rehabLevel);
  const hold = calcHoldAnalysis(prop, rehabLevel);
  const isTarget = score >= 65 || flip.flipScore >= 65 || hold.holdScore >= 65;
  const bestStrat = flip.flipScore > hold.holdScore ? "FLIP" : "HOLD";
  const stratColor = bestStrat === "FLIP" ? "#ff6b35" : "#00c8ff";

  return (
    <div onClick={() => onSelect(prop)}
      style={{
        background: selected ? "#0f0f20" : "#0c0c18",
        border: `1px solid ${selected ? color : isTarget ? "#ff6b3530" : "#14142a"}`,
        borderLeft: `3px solid ${color}`,
        borderRadius: "4px", padding: "13px 15px", cursor: "pointer",
        transition: "all 0.2s", position: "relative",
      }}>
      {isTarget && (
        <div style={{ position: "absolute", top: 0, right: 0, background: `${stratColor}18`, color: stratColor, padding: "3px 10px", fontSize: "8px", letterSpacing: "2px", fontFamily: "monospace", borderBottomLeftRadius: "3px" }}>
          {bestStrat === "FLIP" ? "🔨" : "🏠"} {bestStrat}
        </div>
      )}
      <div style={{ display: "flex", gap: "11px", alignItems: "flex-start" }}>
        <ScoreRing score={score} color={color} size={58} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ color: "#a0a090", fontSize: "11px", fontFamily: "monospace", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", marginBottom: "3px" }}>
            {prop.address}
          </div>
          <div style={{ display: "flex", gap: "5px", marginBottom: "7px", flexWrap: "wrap" }}>
            <Pill text={label} color={color} />
            <Pill text={`${prop.beds}bd/${prop.baths}ba`} color="#555" />
            <Pill text={`${prop.sqft.toLocaleString()}sf`} color="#555" />
            <ConfidenceBadge confidence={prop.compConfidence} />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: "7px" }}>
            {[
              { label: "LIST", value: `$${(prop.listPrice/1000).toFixed(0)}k`, color: "#e8e4d0" },
              { label: "ARV", value: `$${(prop.arv/1000).toFixed(0)}k`, color: "#f39c12" },
              { label: "FLIP", value: `${flip.grossProfit > 0 ? "+" : ""}$${(flip.grossProfit/1000).toFixed(0)}k`, color: flip.grossProfit > 0 ? "#ff6b35" : "#e74c3c" },
              { label: "FLOW", value: `${hold.cashFlow > 0 ? "+" : ""}$${Math.round(hold.cashFlow)}/mo`, color: hold.cashFlow > 0 ? "#00c8ff" : "#e74c3c" },
            ].map(({ label, value, color: c }) => (
              <div key={label}>
                <div style={{ color: "#333", fontSize: "8px" }}>{label}</div>
                <div style={{ color: c, fontFamily: "monospace", fontSize: "11px", fontWeight: "700" }}>{value}</div>
              </div>
            ))}
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: "5px", alignItems: "center" }}>
          <div style={{ textAlign: "center" }}>
            <ScoreRing score={flip.flipScore} color="#ff6b35" size={34} />
            <div style={{ color: "#ff6b35", fontSize: "7px", letterSpacing: "1px" }}>FLIP</div>
          </div>
          <div style={{ textAlign: "center" }}>
            <ScoreRing score={hold.holdScore} color="#00c8ff" size={34} />
            <div style={{ color: "#00c8ff", fontSize: "7px", letterSpacing: "1px" }}>HOLD</div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── DETAIL PANEL ─────────────────────────────────────────────────────────────
function DetailPanel({ prop, onClose, rehabLevel, setRehabLevel, downPct, setDownPct, loanRate, setLoanRate }) {
  const [activeTab, setActiveTab] = useState("comps");
  const { score, color } = calcDealScore(prop);
  const flip = calcFlipAnalysis(prop, rehabLevel);
  const hold = calcHoldAnalysis(prop, rehabLevel, downPct, loanRate);

  const tabBtn = (t, label, tc) => (
    <button onClick={() => setActiveTab(t)}
      style={{ padding: "7px 14px", background: activeTab === t ? tc : "transparent", border: `1px solid ${activeTab === t ? "transparent" : "#1e1e3a"}`, color: activeTab === t ? (t === "comps" ? "#07070f" : "white") : "#555", cursor: "pointer", borderRadius: "3px", fontSize: "10px", letterSpacing: "1px", fontFamily: "monospace", fontWeight: "700", transition: "all 0.2s" }}>
      {label}
    </button>
  );

  return (
    <div style={{ background: "#0a0a18", borderRadius: "4px", border: "1px solid #1a1a2e", borderLeft: `3px solid ${color}`, padding: "18px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "14px" }}>
        <div>
          <div style={{ color: "#e8e4d0", fontFamily: "monospace", fontSize: "12px", fontWeight: "700" }}>{prop.address}</div>
          <div style={{ display: "flex", gap: "5px", marginTop: "5px", flexWrap: "wrap" }}>
            <Pill text={`${prop.beds}bd/${prop.baths}ba`} color="#666" />
            <Pill text={`${prop.sqft.toLocaleString()} sqft`} color="#666" />
            <Pill text={`Built ${prop.yearBuilt}`} color="#555" />
            <Pill text={prop.status} color={prop.status === "Price Reduced" ? "#f39c12" : "#555"} />
          </div>
        </div>
        <button onClick={onClose} style={{ background: "none", border: "none", color: "#333", cursor: "pointer", fontSize: "18px" }}>✕</button>
      </div>

      {/* Rehab Selector */}
      <div style={{ marginBottom: "14px", padding: "10px", background: "#07070f", borderRadius: "3px", border: "1px solid #111" }}>
        <div style={{ color: "#333", fontSize: "8px", letterSpacing: "2px", marginBottom: "7px" }}>REHAB LEVEL</div>
        <div style={{ display: "flex", gap: "5px" }}>
          {Object.entries(REHAB_COSTS).map(([k, v]) => (
            <button key={k} onClick={() => setRehabLevel(k)}
              style={{ flex: 1, padding: "7px 4px", background: rehabLevel === k ? "#1a1a2e" : "transparent", border: `1px solid ${rehabLevel === k ? "#f39c12" : "#1a1a2e"}`, color: rehabLevel === k ? "#f39c12" : "#444", borderRadius: "3px", cursor: "pointer", fontSize: "9px", fontFamily: "monospace" }}>
              {k.toUpperCase()}
              <div style={{ fontSize: "7px", color: "#333", marginTop: "1px" }}>${v.low}–${v.high}/sf</div>
            </button>
          ))}
        </div>
        <div style={{ color: "#444", fontSize: "9px", marginTop: "5px" }}>{REHAB_COSTS[rehabLevel].desc} · Est. <span style={{ color: "#f39c12" }}>${calcRehabCost(prop, rehabLevel).toLocaleString()}</span></div>
      </div>

      <div style={{ display: "flex", gap: "5px", marginBottom: "14px", flexWrap: "wrap" }}>
        {tabBtn("comps", "📊 SOLD COMPS", "#f39c12")}
        {tabBtn("flip", "🔨 FLIP", "#ff6b35")}
        {tabBtn("hold", "🏠 HOLD", "#00c8ff")}
      </div>

      {/* ── SOLD COMPS TAB ── */}
      {activeTab === "comps" && <SoldCompsTable prop={prop} />}

      {/* ── FLIP TAB ── */}
      {activeTab === "flip" && (
        <div>
          <div style={{ display: "flex", gap: "12px", alignItems: "center", marginBottom: "14px" }}>
            <ScoreRing score={flip.flipScore} color="#ff6b35" size={70} />
            <div>
              <div style={{ color: "#ff6b35", fontSize: "10px", letterSpacing: "2px" }}>
                {flip.flipScore >= 80 ? "EXCELLENT FLIP" : flip.flipScore >= 65 ? "GOOD CANDIDATE" : flip.flipScore >= 45 ? "MARGINAL" : "POOR FLIP"}
              </div>
              <div style={{ color: flip.grossProfit > 0 ? "#e8e4d0" : "#e74c3c", fontFamily: "monospace", fontSize: "20px", fontWeight: "700" }}>
                {flip.grossProfit > 0 ? "+" : ""}${flip.grossProfit.toLocaleString()}
              </div>
              <div style={{ color: "#888", fontSize: "11px" }}>{flip.roi.toFixed(1)}% ROI · {flip.annualizedRoi.toFixed(1)}% annualized</div>
              <ConfidenceBadge confidence={prop.compConfidence} />
            </div>
          </div>

          <div style={{ padding: "10px", background: flip.passes70Rule ? "#0d2a1a" : "#2a0d0d", border: `1px solid ${flip.passes70Rule ? "#2ecc7144" : "#e74c3c44"}`, borderRadius: "3px", marginBottom: "14px" }}>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <div>
                <div style={{ color: flip.passes70Rule ? "#2ecc71" : "#e74c3c", fontSize: "10px", fontFamily: "monospace" }}>
                  {flip.passes70Rule ? "✓ PASSES 70% RULE" : "✗ FAILS 70% RULE"}
                </div>
                <div style={{ color: "#444", fontSize: "9px", marginTop: "2px" }}>Max buy = 70% ARV − rehab · ARV from {prop.soldComps.length} sold comps</div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={{ color: "#e8e4d0", fontFamily: "monospace", fontSize: "11px" }}>Max: ${flip.maxBuy70.toLocaleString()}</div>
                <div style={{ color: "#555", fontSize: "9px" }}>Ask: ${flip.purchase.toLocaleString()}</div>
              </div>
            </div>
          </div>

          <div style={{ marginBottom: "14px" }}>
            <div style={{ color: "#333", fontSize: "8px", letterSpacing: "2px", marginBottom: "8px" }}>COST WATERFALL</div>
            <MiniBar label="Purchase Price" value={flip.purchase} max={flip.arv} color="#e8e4d0" format="$" />
            <MiniBar label={`Rehab (${REHAB_COSTS[rehabLevel].label})`} value={flip.rehab} max={flip.arv} color="#f39c12" format="$" />
            <MiniBar label="Buy Closing (3%)" value={flip.buyCosts} max={flip.arv} color="#777" format="$" />
            <MiniBar label={`Holding (${flip.holdMonths}mo)`} value={flip.holdingCosts} max={flip.arv} color="#777" format="$" />
            <MiniBar label={`Hard Money (${flip.holdMonths}mo)`} value={flip.financingCosts} max={flip.arv} color="#777" format="$" />
            <MiniBar label="Sell Costs (8%)" value={flip.sellCosts} max={flip.arv} color="#777" format="$" />
            <div style={{ borderTop: "1px solid #1a1a2e", paddingTop: "8px", marginTop: "4px" }}>
              <MiniBar label="ARV (Sold Comp Avg)" value={flip.arv} max={flip.arv} color="#f39c12" format="$" />
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
            <StatBox label="Total Invested" value={`$${flip.totalInvested.toLocaleString()}`} />
            <StatBox label="Gross Profit" value={`$${flip.grossProfit.toLocaleString()}`} accent={flip.grossProfit > 0 ? "#2ecc71" : "#e74c3c"} />
            <StatBox label="ROI" value={`${flip.roi.toFixed(1)}%`} accent={flip.roi > 15 ? "#2ecc71" : "#f39c12"} />
            <StatBox label="Annualized ROI" value={`${flip.annualizedRoi.toFixed(1)}%`} accent={flip.annualizedRoi > 20 ? "#2ecc71" : "#f39c12"} />
          </div>
        </div>
      )}

      {/* ── HOLD TAB ── */}
      {activeTab === "hold" && (
        <div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", marginBottom: "12px" }}>
            <div>
              <div style={{ color: "#333", fontSize: "8px", letterSpacing: "1px", marginBottom: "5px" }}>DOWN PAYMENT</div>
              <div style={{ display: "flex", gap: "4px" }}>
                {[10, 20, 25, 30].map(p => (
                  <button key={p} onClick={() => setDownPct(p)}
                    style={{ flex: 1, padding: "5px 2px", background: downPct === p ? "#00c8ff18" : "transparent", border: `1px solid ${downPct === p ? "#00c8ff" : "#1a1a2e"}`, color: downPct === p ? "#00c8ff" : "#444", borderRadius: "3px", cursor: "pointer", fontSize: "9px", fontFamily: "monospace" }}>
                    {p}%
                  </button>
                ))}
              </div>
            </div>
            <div>
              <div style={{ color: "#333", fontSize: "8px", letterSpacing: "1px", marginBottom: "5px" }}>INTEREST RATE</div>
              <div style={{ display: "flex", gap: "4px" }}>
                {[6.5, 7.0, 7.5, 8.0].map(r => (
                  <button key={r} onClick={() => setLoanRate(r)}
                    style={{ flex: 1, padding: "5px 2px", background: loanRate === r ? "#00c8ff18" : "transparent", border: `1px solid ${loanRate === r ? "#00c8ff" : "#1a1a2e"}`, color: loanRate === r ? "#00c8ff" : "#444", borderRadius: "3px", cursor: "pointer", fontSize: "9px", fontFamily: "monospace" }}>
                    {r}%
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", gap: "12px", alignItems: "center", marginBottom: "14px" }}>
            <ScoreRing score={hold.holdScore} color="#00c8ff" size={70} />
            <div>
              <div style={{ color: "#00c8ff", fontSize: "10px", letterSpacing: "2px" }}>
                {hold.holdScore >= 80 ? "EXCELLENT RENTAL" : hold.holdScore >= 65 ? "GOOD CANDIDATE" : hold.holdScore >= 45 ? "MARGINAL" : "POOR RENTAL"}
              </div>
              <div style={{ color: hold.cashFlow > 0 ? "#2ecc71" : "#e74c3c", fontFamily: "monospace", fontSize: "20px", fontWeight: "700" }}>
                {hold.cashFlow > 0 ? "+" : ""}${Math.round(hold.cashFlow).toLocaleString()}/mo
              </div>
              <div style={{ color: "#888", fontSize: "11px" }}>{hold.cocReturn.toFixed(1)}% CoC · {hold.capRate.toFixed(1)}% cap rate</div>
            </div>
          </div>

          <div style={{ padding: "10px", background: hold.rentToPrice >= 0.8 ? "#0a1a20" : "#1a0a0a", border: `1px solid ${hold.rentToPrice >= 0.8 ? "#00c8ff33" : "#e74c3c33"}`, borderRadius: "3px", marginBottom: "14px" }}>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <div>
                <div style={{ color: hold.rentToPrice >= 1.0 ? "#2ecc71" : hold.rentToPrice >= 0.8 ? "#f39c12" : "#e74c3c", fontSize: "10px", fontFamily: "monospace" }}>
                  {hold.rentToPrice >= 1.0 ? "✓ PASSES 1% RULE" : hold.rentToPrice >= 0.8 ? "~ NEAR 1% RULE" : "✗ FAILS 1% RULE"}
                </div>
                <div style={{ color: "#444", fontSize: "9px", marginTop: "2px" }}>Target: monthly rent ≥ 1% of purchase price</div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={{ color: "#e8e4d0", fontFamily: "monospace", fontSize: "12px" }}>{hold.rentToPrice.toFixed(2)}%</div>
                <div style={{ color: "#555", fontSize: "9px" }}>${hold.monthlyRent.toLocaleString()}/mo est.</div>
              </div>
            </div>
          </div>

          <div style={{ marginBottom: "14px" }}>
            <div style={{ color: "#333", fontSize: "8px", letterSpacing: "2px", marginBottom: "8px" }}>MONTHLY P&L</div>
            <MiniBar label="Gross Rent" value={hold.monthlyRent} max={hold.monthlyRent} color="#00c8ff" format="$" />
            <MiniBar label="Mortgage (P&I)" value={hold.mortgage} max={hold.monthlyRent} color="#e74c3c" format="$" />
            <MiniBar label="Property Tax" value={hold.propertyTax} max={hold.monthlyRent} color="#c0392b" format="$" />
            <MiniBar label="Insurance" value={hold.insurance} max={hold.monthlyRent} color="#c0392b" format="$" />
            <MiniBar label="Maintenance (8%)" value={hold.maintenance} max={hold.monthlyRent} color="#c0392b" format="$" />
            <MiniBar label="Vacancy (7%)" value={hold.vacancy} max={hold.monthlyRent} color="#c0392b" format="$" />
            <MiniBar label="Mgmt Fee (8%)" value={hold.mgmtFee} max={hold.monthlyRent} color="#c0392b" format="$" />
            <div style={{ borderTop: "1px solid #1a1a2e", paddingTop: "8px", marginTop: "4px" }}>
              <MiniBar label="Net Cash Flow" value={Math.abs(hold.cashFlow)} max={hold.monthlyRent} color={hold.cashFlow > 0 ? "#2ecc71" : "#e74c3c"} format="$" />
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
            <StatBox label="Cash Invested" value={`$${hold.totalCashIn.toLocaleString()}`} sub={`${downPct}% down + rehab`} />
            <StatBox label="Annual Cash Flow" value={`$${Math.round(hold.annualCashFlow).toLocaleString()}`} accent={hold.annualCashFlow > 0 ? "#2ecc71" : "#e74c3c"} />
            <StatBox label="Cash-on-Cash" value={`${hold.cocReturn.toFixed(1)}%`} accent={hold.cocReturn > 8 ? "#2ecc71" : hold.cocReturn > 4 ? "#f39c12" : "#e74c3c"} />
            <StatBox label="Cap Rate" value={`${hold.capRate.toFixed(1)}%`} accent={hold.capRate > 6 ? "#2ecc71" : "#f39c12"} />
            <StatBox label="GRM" value={hold.grm.toFixed(1)} sub="target < 12" />
            <StatBox label="Market Rent" value={`$${hold.monthlyRent.toLocaleString()}/mo`} accent="#00c8ff" />
          </div>
        </div>
      )}
    </div>
  );
}

// ─── MAIN APP ─────────────────────────────────────────────────────────────────
export default function DealFinderV3() {
  const [zip, setZip] = useState("");
  const [minBeds, setMinBeds] = useState("0");
  const [maxPrice, setMaxPrice] = useState("");
  const [sortBy, setSortBy] = useState("score");
  const [stratFilter, setStratFilter] = useState("all");
  const [targetsOnly, setTargetsOnly] = useState(false);
  const [listings, setListings] = useState([]);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [selected, setSelected] = useState(null);
  const [rehabLevel, setRehabLevel] = useState("medium");
  const [downPct, setDownPct] = useState(25);
  const [loanRate, setLoanRate] = useState(7.5);

  const handleSearch = useCallback(async () => {
    if (!zip || zip.length < 3) return;
    setLoading(true); setSelected(null);
    try {
      setListings(await fetchProperties(zip));
      setSearched(true);
    } finally { setLoading(false); }
  }, [zip]);

  const scored = listings.map(prop => {
    const { score, color, label } = calcDealScore(prop);
    const flip = calcFlipAnalysis(prop, rehabLevel);
    const hold = calcHoldAnalysis(prop, rehabLevel, downPct, loanRate);
    return { ...prop, score, color, label, flipScore: flip.flipScore, holdScore: hold.holdScore, cashFlow: hold.cashFlow, flipProfit: flip.grossProfit };
  });

  const filtered = scored.filter(p => {
    if (parseInt(minBeds) > 0 && p.beds < parseInt(minBeds)) return false;
    if (maxPrice && p.listPrice > parseInt(maxPrice.replace(/,/g, ""))) return false;
    if (targetsOnly && p.score < 65 && p.flipScore < 65 && p.holdScore < 65) return false;
    if (stratFilter === "flip" && p.flipScore < 55) return false;
    if (stratFilter === "hold" && p.holdScore < 55) return false;
    return true;
  }).sort((a, b) => {
    if (sortBy === "score") return b.score - a.score;
    if (sortBy === "flip") return b.flipScore - a.flipScore;
    if (sortBy === "hold") return b.holdScore - a.holdScore;
    if (sortBy === "cashflow") return b.cashFlow - a.cashFlow;
    if (sortBy === "profit") return b.flipProfit - a.flipProfit;
    if (sortBy === "price") return a.listPrice - b.listPrice;
    if (sortBy === "confidence") return b.compConfidence - a.compConfidence;
    return 0;
  });

  return (
    <div style={{ minHeight: "100vh", background: "#07070f", color: "#e8e4d0", fontFamily: "monospace" }}>

      {/* Header */}
      <div style={{ background: "#0a0a18", borderBottom: "1px solid #111", padding: "14px 26px", display: "flex", alignItems: "center", gap: "16px" }}>
        <div>
          <div style={{ fontSize: "17px", fontWeight: "700", letterSpacing: "4px" }}>
            <span style={{ color: "#ff6b35" }}>DEAL</span><span style={{ color: "#e8e4d0" }}>FINDER</span>
            <span style={{ color: "#f39c12", fontSize: "9px", marginLeft: "8px", letterSpacing: "2px" }}>v3 · SOLD COMPS</span>
          </div>
          <div style={{ fontSize: "8px", letterSpacing: "3px", color: "#252535", marginTop: "1px" }}>FLIP · HOLD · ARV FROM RECENTLY SOLD DATA</div>
        </div>
        <div style={{ display: "flex", gap: "14px", marginLeft: "auto", alignItems: "center", flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
            <span style={{ color: "#333", fontSize: "8px" }}>REHAB:</span>
            {Object.keys(REHAB_COSTS).map(k => (
              <button key={k} onClick={() => setRehabLevel(k)}
                style={{ padding: "3px 7px", background: rehabLevel === k ? "#f39c1218" : "transparent", border: `1px solid ${rehabLevel === k ? "#f39c12" : "#1a1a2e"}`, color: rehabLevel === k ? "#f39c12" : "#333", borderRadius: "3px", cursor: "pointer", fontSize: "8px", fontFamily: "monospace" }}>
                {k.toUpperCase()}
              </button>
            ))}
          </div>
          <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
            <span style={{ color: "#333", fontSize: "8px" }}>DOWN:</span>
            {[10,20,25,30].map(p => (
              <button key={p} onClick={() => setDownPct(p)}
                style={{ padding: "3px 6px", background: downPct === p ? "#00c8ff18" : "transparent", border: `1px solid ${downPct === p ? "#00c8ff" : "#1a1a2e"}`, color: downPct === p ? "#00c8ff" : "#333", borderRadius: "3px", cursor: "pointer", fontSize: "8px", fontFamily: "monospace" }}>
                {p}%
              </button>
            ))}
          </div>
          <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
            <span style={{ color: "#333", fontSize: "8px" }}>RATE:</span>
            {[6.5,7.0,7.5,8.0].map(r => (
              <button key={r} onClick={() => setLoanRate(r)}
                style={{ padding: "3px 6px", background: loanRate === r ? "#00c8ff18" : "transparent", border: `1px solid ${loanRate === r ? "#00c8ff" : "#1a1a2e"}`, color: loanRate === r ? "#00c8ff" : "#333", borderRadius: "3px", cursor: "pointer", fontSize: "8px", fontFamily: "monospace" }}>
                {r}%
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Search */}
      <div style={{ padding: "14px 26px", borderBottom: "1px solid #0e0e1e", background: "#0a0a18", display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "flex-end" }}>
        <div>
          <div style={{ color: "#333", fontSize: "8px", letterSpacing: "2px", marginBottom: "4px" }}>ZIP CODE</div>
          <input value={zip} onChange={e => setZip(e.target.value)} onKeyDown={e => e.key === "Enter" && handleSearch()}
            placeholder="e.g. 78701"
            style={{ background: "#07070f", border: "1px solid #1a1a2e", borderBottom: "2px solid #ff6b35", color: "#e8e4d0", padding: "7px 11px", borderRadius: "3px 3px 0 0", fontSize: "13px", width: "125px", fontFamily: "monospace" }} />
        </div>
        <div>
          <div style={{ color: "#333", fontSize: "8px", letterSpacing: "2px", marginBottom: "4px" }}>MIN BEDS</div>
          <select value={minBeds} onChange={e => setMinBeds(e.target.value)}
            style={{ background: "#07070f", border: "1px solid #1a1a2e", color: "#e8e4d0", padding: "7px 10px", borderRadius: "3px", fontSize: "12px", fontFamily: "monospace" }}>
            {["Any","2","3","4","5"].map((v,i) => <option key={v} value={i === 0 ? "0" : v}>{v}</option>)}
          </select>
        </div>
        <div>
          <div style={{ color: "#333", fontSize: "8px", letterSpacing: "2px", marginBottom: "4px" }}>MAX PRICE</div>
          <input value={maxPrice} onChange={e => setMaxPrice(e.target.value)} placeholder="500000"
            style={{ background: "#07070f", border: "1px solid #1a1a2e", color: "#e8e4d0", padding: "7px 10px", borderRadius: "3px", fontSize: "12px", width: "110px", fontFamily: "monospace" }} />
        </div>
        <div>
          <div style={{ color: "#333", fontSize: "8px", letterSpacing: "2px", marginBottom: "4px" }}>STRATEGY</div>
          <div style={{ display: "flex", gap: "4px" }}>
            {[["all","ALL"],["flip","🔨 FLIP"],["hold","🏠 HOLD"]].map(([v,l]) => (
              <button key={v} onClick={() => setStratFilter(v)}
                style={{ padding: "7px 9px", background: stratFilter === v ? (v === "flip" ? "#ff6b3518" : v === "hold" ? "#00c8ff18" : "#1a1a2e") : "transparent", border: `1px solid ${stratFilter === v ? (v === "flip" ? "#ff6b35" : v === "hold" ? "#00c8ff" : "#444") : "#1a1a2e"}`, color: stratFilter === v ? (v === "flip" ? "#ff6b35" : v === "hold" ? "#00c8ff" : "#e8e4d0") : "#444", borderRadius: "3px", cursor: "pointer", fontSize: "10px", fontFamily: "monospace" }}>
                {l}
              </button>
            ))}
          </div>
        </div>
        <button onClick={handleSearch} disabled={loading || !zip}
          style={{ background: zip ? "#ff6b35" : "#1a0e08", color: zip ? "white" : "#333", border: "none", padding: "7px 22px", borderRadius: "3px", cursor: zip ? "pointer" : "not-allowed", fontSize: "11px", letterSpacing: "2px", fontFamily: "monospace", fontWeight: "700" }}>
          {loading ? "SCANNING..." : "SCAN MARKET"}
        </button>
      </div>

      {/* Results */}
      <div style={{ display: "flex", height: "calc(100vh - 156px)", minHeight: "500px" }}>
        <div style={{ flex: selected ? "0 0 50%" : "1", overflowY: "auto", padding: "18px 18px 18px 26px", transition: "flex 0.3s ease" }}>

          {!searched && !loading && (
            <div style={{ textAlign: "center", paddingTop: "80px", color: "#1a1a2a" }}>
              <div style={{ fontSize: "50px", marginBottom: "12px" }}>🏚</div>
              <div style={{ fontSize: "12px", letterSpacing: "3px", color: "#252535" }}>ENTER A ZIP CODE TO BEGIN</div>
              <div style={{ fontSize: "9px", marginTop: "6px", color: "#1a1a2a" }}>ARV calculated from recently sold comps</div>
            </div>
          )}

          {loading && (
            <div style={{ textAlign: "center", paddingTop: "80px" }}>
              <div style={{ color: "#ff6b35", fontSize: "11px", letterSpacing: "3px", animation: "pulse 1.5s infinite" }}>SCANNING MARKET...</div>
              <div style={{ color: "#1a1a2a", fontSize: "9px", marginTop: "6px" }}>Fetching listings · Pulling sold comps · Calculating ARV</div>
            </div>
          )}

          {searched && !loading && (
            <>
              <div style={{ display: "flex", gap: "20px", marginBottom: "14px", flexWrap: "wrap" }}>
                {[
                  { label: "LISTINGS", value: filtered.length, color: "#e8e4d0" },
                  { label: "FLIP TARGETS", value: filtered.filter(p => p.flipScore >= 65).length, color: "#ff6b35" },
                  { label: "HOLD TARGETS", value: filtered.filter(p => p.holdScore >= 65).length, color: "#00c8ff" },
                  { label: "HIGH CONF COMPS", value: filtered.filter(p => p.compConfidence >= 70).length, color: "#f39c12" },
                ].map(({ label, value, color }) => (
                  <div key={label}>
                    <div style={{ color: "#252535", fontSize: "8px", letterSpacing: "1px" }}>{label}</div>
                    <div style={{ color, fontWeight: "700", fontSize: "16px" }}>{value}</div>
                  </div>
                ))}
              </div>

              <div style={{ display: "flex", gap: "6px", marginBottom: "12px", flexWrap: "wrap", alignItems: "center" }}>
                <span style={{ color: "#252535", fontSize: "8px" }}>SORT:</span>
                {[["score","DEAL"],["flip","FLIP"],["hold","HOLD"],["cashflow","CASH FLOW"],["profit","PROFIT"],["confidence","COMP CONF"],["price","PRICE"]].map(([v,l]) => (
                  <button key={v} onClick={() => setSortBy(v)}
                    style={{ background: sortBy === v ? "#1a1a2e" : "transparent", border: `1px solid ${sortBy === v ? "#444" : "#111"}`, color: sortBy === v ? "#e8e4d0" : "#333", padding: "3px 7px", borderRadius: "3px", cursor: "pointer", fontSize: "8px", letterSpacing: "1px", fontFamily: "monospace" }}>
                    {l}
                  </button>
                ))}
                <button onClick={() => setTargetsOnly(!targetsOnly)}
                  style={{ background: targetsOnly ? "#ff6b3514" : "transparent", border: `1px solid ${targetsOnly ? "#ff6b35" : "#111"}`, color: targetsOnly ? "#ff6b35" : "#333", padding: "3px 7px", borderRadius: "3px", cursor: "pointer", fontSize: "8px", fontFamily: "monospace" }}>
                  {targetsOnly ? "✓ " : ""}TARGETS ONLY
                </button>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                {filtered.map(prop => (
                  <PropertyCard key={prop.id} prop={prop} onSelect={setSelected} selected={selected?.id === prop.id} rehabLevel={rehabLevel} />
                ))}
                {filtered.length === 0 && (
                  <div style={{ textAlign: "center", paddingTop: "40px", color: "#1a1a2a", fontSize: "11px", letterSpacing: "2px" }}>NO PROPERTIES MATCH FILTERS</div>
                )}
              </div>
            </>
          )}
        </div>

        {selected && (
          <div style={{ flex: "0 0 50%", overflowY: "auto", padding: "18px 26px 18px 14px", borderLeft: "1px solid #0e0e1e" }}>
            <DetailPanel prop={selected} onClose={() => setSelected(null)}
              rehabLevel={rehabLevel} setRehabLevel={setRehabLevel}
              downPct={downPct} setDownPct={setDownPct}
              loanRate={loanRate} setLoanRate={setLoanRate} />
          </div>
        )}
      </div>

      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Courier+Prime:wght@400;700&display=swap');
        * { box-sizing: border-box; }
        ::-webkit-scrollbar { width: 3px; background: #07070f; }
        ::-webkit-scrollbar-thumb { background: #1a1a2e; border-radius: 2px; }
        @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.3} }
        button:focus, input:focus, select:focus { outline: 1px solid #ff6b3544; }
      `}</style>
    </div>
  );
}
