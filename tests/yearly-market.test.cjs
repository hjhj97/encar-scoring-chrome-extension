const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = ['constants.js', 'detail-parser.js']
  .map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');

function load(fetch) {
  const context = vm.createContext({
    window: {}, fetch, Date, Math, Promise, URL, URLSearchParams,
    setTimeout: (fn) => setTimeout(fn, 0), console: { log() {}, warn() {} }, DEFAULT_WEIGHTS: {}
  });
  vm.runInContext(`${source}\nthis.DetailParser = DetailParser;`, context);
  return context.DetailParser;
}

const year = new Date().getFullYear() - 3;
const vehicle = { vehicleId: 1, vehicleNo: '12가3456', category: { modelGroupName: 'GV80', modelName: 'GV80', gradeName: '가솔린 2.5T' },
  spec: {}, advertisement: { price: 5000 }, condition: { accident: { recordView: false } } };
const search = { Count: 2, SearchResults: [
  { Id: 1, Price: 5000, Year: `${year}03`, Model: 'GV80', Badge: '가솔린 2.5T' },
  { Id: 2, Price: 6000, Year: `${year}05`, Model: 'GV80', Badge: '가솔린 2.5T' }
] };
const json = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });

test('상세 분석에 필요한 가격·주행거리만 기존 시세 조회에서 보관하며 트림과 중복 광고를 거른다', async () => {
  let calls = 0;
  const row = search.SearchResults[0];
  const parser = load(async url => {
    if (url.includes('/vehicle/')) return json(vehicle);
    if (!url.includes('search/car/list')) return json(null, 404);
    calls++;
    return json({ Count: 6, SearchResults: [
      { ...row, Mileage: 38000 }, search.SearchResults[1],
      { ...row, Badge: '디젤' }, { ...row, Model: '이전 세대' },
      { ...row, ServiceCopyCar: 'DUPLICATION' }, { ...row, SellType: '리스' }
    ] });
  });
  const first = (await parser.fetchDetailData(1)).yearlyMarketData;
  const second = (await parser.fetchDetailData(2)).yearlyMarketData;
  assert.equal(first, second);
  assert.equal(calls, 1);
  assert.equal(first.points[0].avgPrice, 5500);
  assert.equal(first.samples.length, 2);
  assert.deepEqual({ ...first.samples[0] }, { id: '1', price: 5000, year, month: 3, mileage: 38000 });
  assert.equal(first.samples[1].mileage, null);
});

test('연식별 시세: 429는 재시도해 가격 기준을 얻는다', async () => {
  let searchCalls = 0;
  const parser = load(async (url) => {
    if (url.includes('/vehicle/')) return json(vehicle);
    if (url.includes('search/car/list')) return ++searchCalls === 1 ? json(null, 429) : json(search);
    return json(null, 404);
  });
  const data = await parser.fetchDetailData(1);
  assert.equal(data.yearlyMarketData?.points?.[0]?.avgPrice, 5500);
});

test('연식별 시세: 실패 결과는 캐시하지 않아 다음 매물에서 다시 조회한다', async () => {
  let fail = true;
  const parser = load(async (url) => {
    if (url.includes('/vehicle/')) return json(vehicle);
    if (url.includes('search/car/list')) return fail ? json(null, 500) : json(search);
    return json(null, 404);
  });
  assert.equal((await parser.fetchDetailData(1)).yearlyMarketData, null);
  fail = false;
  assert.equal((await parser.fetchDetailData(2)).yearlyMarketData?.points?.[0]?.avgPrice, 5500);
});

test('엔카가 과대 요청에 HTTP 200 빈 목록을 보내도 연식·주행거리 비교와 동급 시세가 표시된다', async () => {
  const car = { ...vehicle, category: { modelGroupName: '5시리즈', modelName: '5시리즈 (G30)',
    gradeName: '530i 럭셔리', formYear: String(year) } };
  const rows = [year, year, year - 1].map((y, i) => ({
    Id: i + 1, Year: y * 100 + 3, Mileage: 41000, Model: car.category.modelName,
    Badge: '530i M 스포츠', Price: 3000 - 100 * i
  }));
  rows.push({ ...rows[0], Id: 4, Badge: '530e 럭셔리' });
  const requests = [];
  const parser = load(async url => {
    if (url.includes('/readside/vehicle/')) return json(car);
    if (!url.includes('/search/')) return json(null, 404);
    const params = new URL(url).searchParams;
    requests.push(params);
    return json(Number(params.get('sr').split('|')[3]) > 400
      ? { Count: 0, SearchResults: [] } : { Count: rows.length, SearchResults: rows });
  });
  const { yearlyMarketData } = await parser.fetchDetailData(1);
  const analysis = vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../analysis-dialog.js'), 'utf8')
    + '\nEncarAnalysis');
  const samples = yearlyMarketData?.samples || [];
  const years = analysis.compare(samples, year, false);
  assert.deepEqual(Array.from(years, r => [r.key, r.cars.length, r.price]), [[year, 2, 2950], [year - 1, 1, 2800]]);
  assert.equal(analysis.compare(samples, year, true)[0].cars.length, 2);
  assert.equal((await parser.fetchTooltipExtras(1)).marketPriceData.count, 3);
  assert.equal(requests.length, 2);
  for (const p of requests) assert.match(p.get('q'), /ServiceCopyCar\.ORIGINAL/);
});
