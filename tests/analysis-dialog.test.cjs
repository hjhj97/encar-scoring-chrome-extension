const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const context = vm.createContext({ Date, Math });
const D = vm.runInContext(source('depreciation.js') + '\nEncarDepreciation', context);
const A = vm.runInContext(source('analysis-dialog.js') + '\nEncarAnalysis', context);
const curve = {
  // 2년까지 매년 10%, 2년부터 매년 5% 하락. 주행은 1만km마다 3% 하락.
  slopes: D.AGE_EDGES.slice(0, -1).map(age => Math.log(age < 2 ? 0.90 : 0.95)),
  minAge: 0.5, maxAge: 8, typicalKmPerYear: 1.5, mileageCoef: Math.log(0.97)
};
const input = { age: 1, price: 4000, years: 3, annualKm: 15000 };

test('가로축은 등록연월에서 시작하고 경과 개월 수에 맞춰 현재와 보유 종료 시점을 배치한다', () => {
  const car = { year: 22, month: 7, price: 4000, originPrice: 6800, mileage: 57000 };
  const today = new Date(2026, 11, 14);
  const age = 53 / 12;
  const { marks, path, bands } = A.priceTimeline(curve, car, age, 3, 15000, today);
  const [origin, now] = marks;
  assert.equal(origin.label, '출고');
  assert.equal(origin.date, '2022.07');
  assert.equal(origin.x, 0);
  assert.equal(origin.price, 6800);
  assert.equal(now.label, '현재');
  assert.equal(now.date, '2026.12');
  assert.equal(now.x, 100 * 53 / (53 + 36));
  assert.equal(now.price, 4000);
  assert.ok(path.startsWith(`M${now.x},${now.y} `));
  assert.ok(bands.every(band => band.left > now.x));
  const end = marks.at(-1);
  assert.equal(end.label, '3년 후');
  assert.equal(end.date, '2029.12');
  assert.equal(end.x, 100);
  assert.equal(end.mileage, 102000);
  assert.equal(Math.round(end.price), D.forecast(curve, { ...input, age }).price);
  assert.ok(origin.y < now.y && now.y < end.y);
});

test('보유 조건은 미래 구간에만 반영하고 감가 완화 음영도 현재 이후에만 표시한다', () => {
  const car = { year: 25, month: 12, price: 4000, originPrice: 5100 };
  const today = new Date(2026, 11, 14);
  const a = A.priceTimeline(curve, car, 1, 3, 10000, today);
  const b = A.priceTimeline(curve, car, 1, 3, 20000, today);
  assert.equal(a.marks[1].x, 25);
  assert.ok(a.bands.length > 0);
  assert.ok(a.bands.every(band => band.left >= 50 && band.width === 25));
  assert.ok(a.marks.slice(0, 2).every((m, i) => m.price === b.marks[i].price && m.x === b.marks[i].x));
  assert.ok(a.marks.at(-1).price > b.marks.at(-1).price);
  const shorter = A.priceTimeline(curve, car, 1, 1, 10000, today);
  assert.equal(shorter.marks[1].x, 50);
  assert.equal(shorter.marks[2].date, '2027.06');
  assert.equal(shorter.marks.at(-1).price, a.marks[2].price);
});

test('신차가 미상은 가격 좌표를 만들지 않고 출고 당월에는 출고와 현재를 한 눈금으로 합친다', () => {
  const car = { year: 25, month: 12, price: 4000 };
  const today = new Date(2026, 11, 14);
  const missing = A.priceTimeline(curve, car, 1, 1, 10000, today);
  assert.equal(missing.marks[0].x, 0);
  assert.equal(missing.marks[0].price, null);
  assert.equal(missing.marks[0].y, null);
  assert.ok(missing.path.startsWith('M50,'));
  const same = A.priceTimeline(curve, { ...car, year: 26, originPrice: 5000 }, 0, 1, 10000, today);
  assert.equal(same.marks[0].label, '출고·현재');
  assert.equal(same.marks[0].price, 4000);
  assert.equal(same.marks.filter(mark => mark.x === 0).length, 1);
});

test('1년 예측은 모델 평균 주행거리로 설정하면 기존 툴팁과 일치한다', () => {
  const value = D.forecast(curve, { ...input, years: 1 });
  assert.equal(value.loss, Math.round(D.estimate(curve, input).yearLoss));
  assert.equal(value.range, null);
});

test('3년 보유는 연식 구간과 추가 주행을 누적하고 감가 요인의 합이 총액과 일치한다', () => {
  const value = D.forecast(curve, input);
  assert.equal(value.loss, Math.round(4000 * (1 - 0.9 * 0.95 ** 2 * 0.97 ** 4.5)));
  assert.equal(value.ageLoss, Math.round(4000 * (1 - 0.9 * 0.95 ** 2)));
  assert.equal(value.loss, value.ageLoss + value.mileageLoss);
  assert.equal(value.price + value.loss, input.price);
  assert.equal(value.monthly, value.loss / 36);
  const more = D.forecast(curve, { ...input, annualKm: 20000 });
  assert.equal(more.ageLoss, value.ageLoss);
  assert.ok(more.mileageLoss > value.mileageLoss);
  const longer = D.forecast(curve, { ...input, years: 5 });
  assert.ok(longer.price < more.price);
});

test('추정 범위에도 선택한 기간과 주행거리를 동일하게 적용한다', () => {
  const sample = { ...curve, typicalKmPerYear: 9 };
  const result = D.forecast({ ...curve, bootstrap: [sample, sample] }, input);
  assert.deepEqual([...result.range], [result.loss, result.loss]);
});

test('관측 연식 밖의 전망, 가격 미상과 상담가는 감가 0원으로 오인하지 않는다', () => {
  assert.ok(D.forecast(curve, { ...input, age: 5 }));
  assert.equal(D.forecast(null, input), null);
  for (const change of [{ age: 5.01 }, { age: 0.1 }, { age: null }, { price: 9999 },
    { price: 0 }, { years: 0 }, { years: NaN }, { annualKm: -1 }]) {
    assert.equal(D.forecast(curve, { ...input, ...change }), null);
  }
});

test('연식별 중앙값 및 같은 등록연도의 3만km 구간을 중복·미상·미래 등록 없이 집계한다', () => {
  const today = new Date(2026, 5, 1);
  const samples = [
    { id: '10', year: 2023, month: 3, mileage: 29999, price: 1300 },
    { id: '10', year: 2023, month: 3, mileage: 29999, price: 1300 },
    { id: '11', year: 2023, month: 9, mileage: 30000, price: 1000 },
    { id: '12', year: 2023, month: 9, mileage: null, price: 1800 },
    { id: '13', year: 2022, month: 9, mileage: 32000, price: 800 },
    { id: '14', year: 2022, month: 3, mileage: 36000, price: 700 },
    { id: '15', year: 2026, month: 7, mileage: 100, price: 4000 }
  ];
  const byYear = A.compare(samples, 2023, false, today);
  assert.equal(byYear.length, 2);
  assert.equal(byYear[0].price, 1300);
  assert.equal(byYear[0].cars.length, 3);
  assert.equal(byYear[1].price, 750);
  assert.equal(byYear[1].age, 4);
  const byKm = A.compare(samples, 2023, true, today);
  assert.equal(byKm.length, 2);
  assert.equal(byKm[0].cars.length, 1);
  assert.equal(byKm[1].label, '3~6만km');
  assert.equal(byKm[1].price, 1000);
  assert.equal(A.compare([], 2023, true, today).length, 0);
});
