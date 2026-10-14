const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const dataSource = fs.readFileSync(path.join(root, 'recent-listings-data.js'), 'utf8');
const uiSource = fs.readFileSync(path.join(root, 'recent-listings.js'), 'utf8');
const now = Date.parse('2026-10-11T20:00:00+09:00');
class FixedDate extends Date { static now() { return now; } }
const fresh = '2026-10-11T19:00:00';
const row = id => ({ Id: String(id), Manufacturer: '기아', Model: '테스트', Badge: '1.6', Price: 2000, SellType: '일반' });
const vehicle = (id, date = fresh) => ({ vehicleId: id, manage: { firstAdvertisedDateTime: date },
  advertisement: { price: 2100 }, category: { yearMonth: '202501' }, spec: { mileage: 13000 } });

function setup({ rows = [row(1)], count = rows.length, cars = {}, status = 200, request } = {}) {
  const calls = [];
  let listener;
  const context = vm.createContext({
    URL, Date: FixedDate, Map, AbortController, console,
    setTimeout: (fn, ms) => ms === 25000 ? setTimeout(fn, ms) : setImmediate(fn),
    clearTimeout,
    chrome: { runtime: { onConnect: { addListener: fn => { listener = fn; } } } },
    fetch: async (url, options) => {
      calls.push({ url: new URL(url), options });
      if (request) return request(url, options);
      const id = String(url).match(/\/vehicle\/(\d+)$/)?.[1];
      const code = id ? (cars[id] === null ? 404 : status) : 200;
      return { ok: code === 200, status: code, headers: { get: () => '30' },
        json: async () => id ? (cars[id] || vehicle(Number(id))) : { Count: count, SearchResults: rows } };
    }
  });
  vm.runInContext(dataSource + '\nglobalThis.api = EncarRecentListings;', context);
  const progress = [];
  const scan = (offset = 0, signal = new AbortController().signal) => context.api.scan({ offset, asOf: now, signal, progress: item => progress.push(item) });
  return { api: context.api, scan, progress, calls, listener };
}

test('홈에서만 허용: 상세·검색·외부 사이트·위장 호스트 거부', () => {
  const { api } = setup();
  for (const url of ['https://www.encar.com/', 'https://www.encar.com/index.do?x=1', 'https://car.encar.com/', 'https://fem.encar.com/']) {
    assert.equal(api.isHome(url), true, url);
  }
  for (const url of [null, 'http://www.encar.com/', 'https://www.encar.com.evil.test/', 'https://car.encar.com/list/car', 'https://fem.encar.com/cars/detail/1']) {
    assert.equal(api.isHome(url), false, String(url));
  }
});

test('7일 경계·미래 제외 및 한국 시간/Z/offset 해석', () => {
  const { api } = setup();
  const listing = date => api.toListing(row(1), vehicle(1, date), now);
  assert.ok(listing('2026-10-04T20:00:00'));
  assert.ok(listing('2026-10-04T11:00:00Z'));
  assert.ok(listing('2026-10-04T20:00:00+09:00'));
  assert.ok(listing('2026-10-11T20:00:00'));
  for (const date of ['2026-10-04T19:59:59.999', '2026-10-11T20:00:00.001', null, '', 'bad',
    '2026-09-31T10:00:00', '2026-13-01T10:00:00', '2026-10-11T25:00:00', '2026-10-11']) {
    assert.equal(listing(date), null, String(date));
  }
});

test('광고 등록 기준: 수정일·차량 등록일 대신 firstAdvertisedDateTime만 사용', () => {
  const { api } = setup();
  const old = vehicle(1, '2026-08-01T12:00:00');
  old.manage.modifyDateTime = fresh;
  assert.equal(api.toListing(row(1), old, now), null);
  const recent = vehicle(1);
  recent.manage.registDateTime = '2025-01-01T00:00:00';
  recent.manage.reRegistered = true;
  assert.equal(api.toListing(row(1), recent, now).reRegistered, true);
});

test('실제 차량 ID·가격·연식을 사용하고 없는 세부등급은 숨김', () => {
  const { api } = setup();
  const listing = api.toListing({ ...row(9), BadgeDetail: '(세부등급 없음)', SellType: '리스' }, vehicle(1), now);
  assert.equal(listing.id, '1');
  assert.equal(listing.price, 2100);
  assert.equal(listing.yearMonth, '202501');
  assert.equal(listing.sellType, '리스');
  assert.doesNotMatch(listing.title, /없음/);
});

test('검색+기본 상세만 조회, 최근 광고만 표시하며 오래된 항목에서 임의 종료하지 않음', async () => {
  const env = setup({ rows: [row(1), row(2), row(3), row(4)], count: 50,
    cars: { 1: vehicle(1, '2026-09-01T10:00:00'), 2: null, 3: vehicle(3, null) } });
  const result = await env.scan();
  assert.equal(result.nextOffset, 4);
  assert.equal(result.hasMore, true);
  assert.equal(env.progress.filter(x => x.listing).length, 1);
  assert.equal(env.progress.filter(x => x.unknown).length, 2);
  assert.equal(env.calls.length, 5);
  assert.match(env.calls[0].url.searchParams.get('q'), /ServiceCopyCar.ORIGINAL/);
  assert.equal(env.calls[0].url.searchParams.get('sr'), '|CreatedDate|0|20');
  assert.ok(env.calls.every(x => x.url.pathname.includes('/vehicle/') || x.url.pathname === '/search/car/list/general'));
  assert.ok(env.calls.every(x => x.options.credentials === 'omit'));
});

test('차량 상세 캐시를 재사용하되 조회 기준 시각으로 다시 판정', async () => {
  const env = setup();
  await env.scan();
  await env.scan();
  assert.equal(env.calls.filter(x => x.url.pathname.includes('/vehicle/')).length, 1);
  assert.equal(env.calls.length, 3);
});

test('한 번에 최대 20건, 전체 500건 한도와 빈 결과를 구분', async () => {
  const env = setup({ rows: Array.from({ length: 25 }, (_, i) => row(i + 1)), count: 1000 });
  const result = await env.scan(480);
  assert.equal(env.progress.length, 20);
  assert.equal(result.nextOffset, 500);
  assert.equal(result.limited, true);
  assert.equal(result.hasMore, false);
  const empty = await setup({ rows: [], count: 0 }).scan();
  assert.equal(empty.hasMore, false);
  await assert.rejects(setup({ rows: [], count: 30 }).scan(), /목록이 비어/);
});

test('429·서버 오류는 자동 재시도하지 않고 종료: 실패를 신규 매물 0건으로 오인하지 않음', async () => {
  for (const status of [429, 503]) {
    const env = setup({ rows: [row(1), row(2)], status });
    await assert.rejects(env.scan(), status === 429 ? /요청이 많아/ : /503/);
    assert.equal(env.calls.length, 2);
    assert.equal(env.progress.length, 0);
  }
});

test('시작 전 취소·잘못된 offset은 요청하지 않음', async () => {
  const env = setup();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(env.scan(0, controller.signal));
  for (const offset of [-1, 500, '0', 1.5]) await assert.rejects(env.scan(offset), /조회 기준/);
  assert.equal(env.calls.length, 0);
});

function port(url) {
  const messages = [], callbacks = {};
  return { name: 'encar-recent-listings', sender: { url }, messages, callbacks,
    onMessage: { addListener: fn => { callbacks.message = fn; } },
    onDisconnect: { addListener: fn => { callbacks.disconnect = fn; } },
    postMessage: message => messages.push(message),
    disconnect() { this.disconnected = true; callbacks.disconnect?.(); } };
}

test('포트: 홈 요청만 허용하고 연결 종료 시 진행 중 fetch 취소', async () => {
  let started, signal;
  const ready = new Promise(resolve => { started = resolve; });
  const env = setup({ request: (_url, options) => {
    signal = options.signal;
    started();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const invalid = port('https://example.test/');
  env.listener(invalid);
  assert.equal(invalid.disconnected, true);
  assert.equal(env.calls.length, 0);
  const valid = port('https://www.encar.com/');
  env.listener(valid);
  const pending = valid.callbacks.message({ type: 'LOAD', offset: 0, asOf: now });
  await ready;
  valid.disconnect();
  await pending;
  assert.equal(signal.aborted, true);
  assert.equal(valid.messages.length, 0);
});

function ui(hostname = 'www.encar.com', pathname = '/', options = {}) {
  function element(tagName = 'div') {
    return {
      tagName, children: [], handlers: {}, attributes: {}, dataset: {}, style: {}, textContent: '', innerHTML: '',
      appendChild(item) { item.remove(); item.parent = this; this.children.push(item); },
      append(...items) { items.forEach(item => this.appendChild(item)); },
      insertBefore(item, next) {
        item.remove(); item.parent = this;
        const index = next ? this.children.indexOf(next) : this.children.length;
        this.children.splice(index, 0, item);
      },
      remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; },
      get lastElementChild() { return this.children.at(-1); },
      replaceChildren() { this.children = []; },
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
      contains(target) { return this === target || this.children.some(child => child.contains(target)); },
      getBoundingClientRect() {
        return this.rect || (this.className === 'encar-recent-tooltip'
          ? { left: 0, top: 0, width: 440, height: 620, right: 440, bottom: 620 }
          : { left: 0, top: 0, width: 1200, height: 900, right: 1200, bottom: 900 });
      },
      showPopover() { this.popoverOpen = true; },
      hidePopover() { this.popoverOpen = false; },
      matches(selector) { return selector === ':popover-open' && this.popoverOpen; },
      addEventListener(name, fn) { this.handlers[name] = fn; },
      showModal() { this.open = true; },
      close() { this.open = false; this.handlers.close?.(); },
      focus() {},
      querySelector(selector) { return elements[selector] ||= element(); }
    };
  }
  const elements = {}, connections = [], observers = [], scoreCalls = [], windowHandlers = {}, documentHandlers = {};
  let storageListener;
  const body = element();
  const context = vm.createContext({
    location: { hostname, pathname }, Date: FixedDate, Intl, AbortController, setTimeout, clearTimeout,
    fetch: options.fetch,
    IntersectionObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); observers.push(this); }
      observe(target) { this.targets.add(target); }
      disconnect() { this.targets.clear(); }
      show(target, isIntersecting = true) { this.callback([{ target, isIntersecting }]); }
    },
    DetailParser: { fetchListingScoreData: async (data, request) => {
      scoreCalls.push(data);
      return options.score ? options.score(data, request) : { year: 25, month: 1, mileage: 12000, price: 2100 };
    } },
    innerWidth: 1440, innerHeight: 1000, addEventListener: (name, fn) => { windowHandlers[name] = fn; },
    document: { body, activeElement: null, getElementById: () => null, createElement: element,
      addEventListener: (name, fn) => { documentHandlers[name] = fn; } },
    chrome: { runtime: { connect() {
      const connection = port();
      connections.push(connection);
      return connection;
    } }, storage: {
      local: { get: async () => ({ weights: options.weights }) },
      onChanged: { addListener: fn => { storageListener = fn; } }
    } }
  });
  context.window = context;
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  for (const file of manifest.content_scripts[0].js.filter(file => file === 'constants.js' || file.startsWith('scoring/'))) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context);
  }
  vm.runInContext(uiSource, context);
  return { elements, connections, body, observers, scoreCalls, storageListener, scoring: context.EncarScoring,
    windowHandlers, documentHandlers, context };
}

const byClass = (node, name) => node.className === name ? node : node.children.map(child => byClass(child, name)).find(Boolean);
const tick = () => new Promise(resolve => setImmediate(resolve));
const listing = id => ({ id: String(id), title: '테스트 차량', price: 2100, yearMonth: '202501', registeredAt: now - 1000, scoreVehicle: vehicle(id) });
function addCard(env, item) {
  env.connections.at(-1).callbacks.message({ type: 'PROGRESS', data: { nextOffset: Number(item.id), listing: item } });
  return env.elements['.encar-recent-results'].children.find(card => card.dataset.carId === item.id);
}
function finishScan(env) {
  env.connections.at(-1).callbacks.message({ type: 'DONE', data: { nextOffset: 20, hasMore: true } });
}

test('UI: 홈에만 버튼 추가, 클릭 전 네트워크/포트 없음, 중복 클릭 방지', () => {
  assert.equal(ui('car.encar.com', '/list/car').body.children.length, 0);
  assert.equal(ui('example.test').body.children.length, 0);
  const env = ui();
  assert.equal(env.body.children.length, 1);
  assert.equal(env.connections.length, 0);
  env.elements['.encar-recent-launch'].handlers.click();
  env.elements['.encar-recent-launch'].handlers.click();
  assert.equal(env.connections.length, 1);
  assert.equal(env.connections[0].messages[0].offset, 0);
  assert.equal(env.elements['.encar-recent-more'].disabled, true);
});

test('UI: API 텍스트는 textContent, 실제 ID 중복 제거, 닫기 취소 후 이어보기', () => {
  const env = ui();
  env.elements['.encar-recent-launch'].handlers.click();
  const connection = env.connections[0];
  const listing = { id: '1', title: '<img src=x onerror=alert(1)>', registeredAt: now - 1000,
    yearMonth: '202501', price: 2000, mileage: 10000, sellType: '리스' };
  for (let nextOffset = 1; nextOffset <= 2; nextOffset++) {
    connection.callbacks.message({ type: 'PROGRESS', data: { nextOffset, listing, unknown: false } });
  }
  const cards = env.elements['.encar-recent-results'].children;
  assert.equal(cards.length, 1);
  assert.equal(byClass(cards[0], 'encar-recent-card-link').href, 'https://fem.encar.com/cars/detail/1');
  assert.equal(byClass(cards[0], 'encar-recent-card-link').rel, 'noopener noreferrer');
  assert.equal(byClass(cards[0], 'encar-recent-model').innerHTML, '');
  assert.equal(byClass(cards[0], 'encar-recent-model').textContent, listing.title);
  assert.match(byClass(cards[0], 'encar-recent-price').textContent, /리스 · 광고 표시가/);
  env.elements.dialog.close();
  assert.equal(connection.disconnected, true);
  env.elements['.encar-recent-more'].handlers.click();
  assert.equal(env.connections[1].messages[0].offset, 2);
});

test('manifest: 홈 전용 스크립트는 기존 점수 스크립트와 분리', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.content_scripts[0].js.at(-1), 'content.js');
  const home = manifest.content_scripts.find(entry => entry.js.includes('recent-listings.js'));
  assert.ok(home.matches.includes('https://www.encar.com/'));
  assert.ok(home.matches.includes('https://www.encar.com/?*'));
  assert.ok(!home.matches.some(pattern => /^https:\/\/[^/]+\/\*$/.test(pattern)));
  assert.ok(home.js.includes('scoring/calculator.js'));
  assert.ok(home.js.includes('detail-parser.js'));
  assert.deepEqual(home.css, ['recent-listings.css']);
  assert.match(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), /importScripts\([^;]*recent-listings-data\.js/);
});

test('대표 사진 우선·Photo 접두사 대체·외부 URL 거부, 채점에는 연락처 없이 기존 기본 정보 재사용', () => {
  const { api } = setup();
  const photo = '/carpicture07/pic4287/42871425_001.jpg';
  const raw = { ...vehicle(1), contact: { userId: 'private', phone: 'private' }, partnership: { diag2Partnered: true, dealer: { name: '제외' } } };
  const result = api.toListing({ ...row(1), Photos: [
    { type: '002', location: '/carpicture07/second.jpg' }, { type: '001', location: photo }
  ] }, raw, now);
  assert.equal(result.imageUrl, `https://ci.encar.com${photo}`);
  assert.equal(result.scoreVehicle.vehicleId, '1');
  assert.equal(result.scoreVehicle.spec.mileage, 13000);
  assert.equal(result.scoreVehicle.contact, undefined);
  assert.equal(result.scoreVehicle.partnership.diag2Partnered, true);
  assert.equal(result.scoreVehicle.partnership.dealer, undefined);
  assert.equal(api.toListing(row(1), { ...raw, photos: [{ code: '001', type: 'OUTER', path: photo }] }, now).imageUrl, `https://ci.encar.com${photo}`);
  assert.equal(api.toListing({ ...row(1), Photo: '/carpicture07/test_' }, raw, now).imageUrl, 'https://ci.encar.com/carpicture07/test_001.jpg');
  for (const location of ['javascript:alert(1)', '//evil.test/car.jpg', 'https://ci.encar.com.evil.test/carpicture07/a.jpg']) {
    assert.equal(api.toListing({ ...row(1), Photos: [{ location }] }, raw, now).imageUrl, '');
  }
});

test('카드: 사진은 위, 모델·가격·배지는 아래, 점진 렌더 시 이미지 유지·오류 대체', () => {
  const env = ui();
  env.elements['.encar-recent-launch'].handlers.click();
  const card = addCard(env, { ...listing(1), imageUrl: 'https://ci.encar.com/carpicture07/car.jpg' });
  const link = byClass(card, 'encar-recent-card-link');
  assert.equal(link.children[0].className, 'encar-recent-photo');
  assert.equal(link.children[1].className, 'encar-recent-info');
  const photo = link.children[0].children[1];
  assert.equal(photo.tagName, 'img');
  assert.equal(photo.loading, 'lazy');
  assert.equal(byClass(card, 'encar-recent-score').dataset.state, 'idle');
  addCard(env, listing(2));
  assert.equal(env.elements['.encar-recent-results'].children[0], card);
  assert.equal(link.children[0].children[1], photo);
  photo.handlers.error();
  assert.equal(photo.hidden, true);
  assert.match(link.children[0].children[0].textContent, /불러올 수 없습니다/);
  env.elements.dialog.close();
});

test('채점: 화면 밖·목록 조회 중은 요청하지 않고 보이는 카드만 채점, 사용자 배점 실시간 갱신', async () => {
  const zeroWeights = { accident: 0, mileage: 0, price: 0, inspection: 0, rental: 0, ownerChanges: 0 };
  const env = ui('www.encar.com', '/', { weights: zeroWeights });
  env.elements['.encar-recent-launch'].handlers.click();
  const visible = addCard(env, listing(1));
  const hidden = addCard(env, listing(2));
  env.observers[0].show(visible);
  await tick();
  assert.equal(env.scoreCalls.length, 0);
  finishScan(env);
  await tick();
  assert.equal(env.scoreCalls.length, 1);
  assert.equal(byClass(visible, 'encar-recent-points').textContent, '0점');
  assert.equal(byClass(hidden, 'encar-recent-score').dataset.state, 'idle');
  env.storageListener({ weights: { newValue: env.scoring.DEFAULT_WEIGHTS } }, 'local');
  assert.notEqual(byClass(visible, 'encar-recent-points').textContent, '0점');
  assert.equal(env.scoreCalls.length, 1);
  assert.match(byClass(visible, 'encar-recent-score').style.background, /linear-gradient/);
  env.elements.dialog.close();
});

test('채점: 한 대씩 처리, 닫기 시 진행 중 요청 취소하고 다음 카드는 호출하지 않음', async () => {
  let signal;
  const env = ui('www.encar.com', '/', {
    score: (_data, request) => request('https://api.encar.com/test'),
    fetch: (_url, options) => {
      signal = options.signal;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
  });
  env.elements['.encar-recent-launch'].handlers.click();
  env.observers[0].show(addCard(env, listing(1)));
  env.observers[0].show(addCard(env, listing(2)));
  finishScan(env);
  await new Promise(resolve => setTimeout(resolve, 750));
  assert.equal(env.scoreCalls.length, 1);
  env.elements.dialog.close();
  await tick();
  assert.equal(signal.aborted, true);
  assert.equal(env.scoreCalls.length, 1);
});

test('채점: 429는 확인 불가, 자동 재시도·나머지 카드 요청 중지', async () => {
  const env = ui('www.encar.com', '/', {
    score: (_data, request) => request('https://api.encar.com/test'),
    fetch: async () => ({ status: 429, ok: false, headers: { get: () => '120' } })
  });
  env.elements['.encar-recent-launch'].handlers.click();
  const card = addCard(env, listing(1));
  env.observers[0].show(card);
  env.observers[0].show(addCard(env, listing(2)));
  finishScan(env);
  await new Promise(resolve => setTimeout(resolve, 750));
  assert.equal(byClass(card, 'encar-recent-points').textContent, '확인 불가');
  assert.equal(env.scoreCalls.length, 1);
  env.elements.dialog.close();
  env.elements['.encar-recent-launch'].handlers.click();
  await tick();
  assert.equal(env.scoreCalls.length, 1);
  env.elements.dialog.close();
});

test('목록이 429로 중단되면 카드 채점·더 보기 요청도 대기', async () => {
  const env = ui();
  env.elements['.encar-recent-launch'].handlers.click();
  env.observers[0].show(addCard(env, listing(1)));
  env.connections[0].callbacks.message({ type: 'ERROR', retryAt: now + 120000, message: '요청 제한' });
  await tick();
  assert.equal(env.scoreCalls.length, 0);
  env.elements['.encar-recent-more'].handlers.click();
  assert.equal(env.connections.length, 1);
  env.elements.dialog.close();
});

test('파서: 기본 상세 재조회 없이 실제 채점 데이터 생성, 모델 시세 캐시·기존 점수와 일치', async () => {
  const context = vm.createContext({ console: { log() {}, warn() {} }, Date, Map, Set, URL,
    fetch: () => { throw new Error('기본 상세 중복 요청'); } });
  context.window = context;
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  for (const file of manifest.content_scripts[0].js.filter(file => file === 'constants.js' || file.startsWith('scoring/') || file === 'detail-parser.js')) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context);
  }
  const parser = vm.runInContext('DetailParser', context);
  const raw = { ...vehicle(1), category: { yearMonth: '202501', modelName: '테스트', modelGroupName: '테스트', gradeName: '1.6', originPrice: 3000 } };
  const calls = [];
  const request = async url => {
    calls.push(url);
    if (url.includes('/search/')) return { Count: 1, SearchResults: [{ ...row(1), Year: '202501' }] };
    return null;
  };
  const data = await parser.fetchListingScoreData(raw, request);
  assert.equal(data.price, 2100);
  assert.equal(data.yearlyMarketData.points[0].avgPrice, 2000);
  assert.ok(Number.isFinite(context.EncarScoring.calculateScore(data).total));
  await parser.fetchListingScoreData({ ...raw, vehicleId: 2 }, request);
  assert.equal(calls.filter(url => url.includes('/search/')).length, 1);
  assert.ok(!calls.some(url => /\/user\/|soldoutCars|\/readside\/vehicle\//.test(url)));
  await assert.rejects(parser.fetchListingScoreData({}, request), /차량 정보/);
  await assert.rejects(parser.fetchListingScoreData(raw, async () => { throw new Error('HTTP 503'); }), /HTTP 503/);
  const other = { ...raw, category: { ...raw.category, modelGroupName: '새 모델' } };
  await assert.rejects(parser.fetchListingScoreData(other, async url => {
    if (url.includes('/search/')) throw new Error('HTTP 429');
    return null;
  }), /HTTP 429/);
  assert.equal((await parser.fetchListingScoreData(other, request)).yearlyMarketData.points[0].avgPrice, 2000);
});

const allText = node => [node.textContent, ...node.children.map(allText)].join(' ');

test('툴팁: hover로 항목별 점수·근거·감점을 표시하고 열린 상태의 배점 변경도 추가 요청 없이 반영', async () => {
  const env = ui('www.encar.com', '/', { score: async () => ({ year: 25, mileage: 12000, price: 2100, originPrice: 3000,
    insuranceCount: 2, myDamageCount: 1, myDamageAmount: 1200000, hasInspection: true, hasReplacement: true,
    hasRentalHistory: true, ownerChangeCount: 3, hasWeldCut: true,
    yearlyMarketData: { points: [{ year: 2025, avgPrice: 2000 }] } }) });
  env.elements['.encar-recent-launch'].handlers.click();
  const card = addCard(env, { ...listing(1), title: '<img src=x onerror=alert(1)>' });
  env.observers[0].show(card);
  finishScan(env);
  await tick();
  const badge = byClass(card, 'encar-recent-score');
  const tooltip = env.elements['.encar-recent-tooltip'];
  badge.handlers.mouseenter();
  assert.equal(tooltip.hidden, false);
  assert.equal(tooltip.popoverOpen, true);
  assert.equal(tooltip.children[0].textContent, '<img src=x onerror=alert(1)>');
  assert.equal(tooltip.children[0].innerHTML, '');
  assert.match(allText(tooltip), /보험처리 2건/);
  assert.match(allText(tooltip), /120만원/);
  assert.match(allText(tooltip), /평균 대비 \+5%/);
  assert.match(allText(tooltip), /명의 변경 3회/);
  assert.match(allText(tooltip), /용접·절단 −30점/);
  assert.equal(tooltip.children.filter(node => node.className === 'encar-recent-tooltip-section').length, 6);
  const before = allText(tooltip);
  env.storageListener({ weights: { newValue: { ...env.scoring.DEFAULT_WEIGHTS, accident: 0, price: 0 } } }, 'local');
  assert.notEqual(allText(tooltip), before);
  assert.equal(env.scoreCalls.length, 1);
  env.elements.dialog.close();
  assert.equal(tooltip.hidden, true);
});

test('툴팁: 배지는 링크와 별도 버튼, 키보드·클릭 지원·Escape로 툴팁만 닫기·창 밖으로 넘치지 않음', () => {
  const env = ui();
  env.elements['.encar-recent-launch'].handlers.click();
  const card = addCard(env, listing(1));
  const badge = byClass(card, 'encar-recent-score');
  badge.rect = { left: 1390, top: 950, right: 1452, bottom: 1012, width: 62, height: 62 };
  env.elements.dialog.rect = { top: 0, bottom: 1000 };
  assert.equal(badge.tagName, 'button');
  assert.equal(badge.parent, card);
  assert.equal(byClass(card, 'encar-recent-card-link').contains(badge), false);
  badge.handlers.focus();
  const tooltip = env.elements['.encar-recent-tooltip'];
  assert.match(allText(tooltip), /목록 확인이 끝나면/);
  assert.equal(badge.attributes['aria-describedby'], 'encar-recent-score-tooltip');
  assert.ok(parseFloat(tooltip.style.left) + 440 <= 1440 - 16);
  assert.ok(parseFloat(tooltip.style.top) + 620 <= 1000 - 16);
  let prevented = false;
  env.elements.dialog.handlers.keydown({ key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() {} });
  assert.equal(prevented, true);
  assert.equal(tooltip.hidden, true);
  assert.equal(env.elements.dialog.open, true);
  assert.equal(badge.attributes['aria-describedby'], undefined);
  badge.handlers.click();
  assert.equal(tooltip.hidden, false);
  env.documentHandlers.pointerdown({ target: env.body });
  assert.equal(tooltip.hidden, true);
  env.elements.dialog.close();
});

test('툴팁: 배지에서 툴팁으로 이동해도 유지, 둘 다 벗어나면 닫힘·새로 조회 시 정리', async () => {
  const env = ui();
  env.elements['.encar-recent-launch'].handlers.click();
  const card = addCard(env, listing(1));
  const badge = byClass(card, 'encar-recent-score');
  const tooltip = env.elements['.encar-recent-tooltip'];
  badge.handlers.mouseenter();
  badge.handlers.mouseleave();
  tooltip.handlers.mouseenter();
  await new Promise(resolve => setTimeout(resolve, 170));
  assert.equal(tooltip.hidden, false);
  tooltip.handlers.mouseleave();
  await new Promise(resolve => setTimeout(resolve, 170));
  assert.equal(tooltip.hidden, true);
  badge.handlers.mouseenter();
  finishScan(env);
  env.elements['.encar-recent-refresh'].handlers.click();
  assert.equal(tooltip.hidden, true);
  env.elements.dialog.close();
});

test('툴팁: 실패·비공개 정보를 무사고나 이력 없음으로 바꾸지 않음', async () => {
  const env = ui('www.encar.com', '/', { score: async () => ({ year: 25, price: 2100,
    isInsurancePrivate: true, isInspectionPrivate: true, ownerChangeCount: 0, hasRentalHistory: false }) });
  env.elements['.encar-recent-launch'].handlers.click();
  const card = addCard(env, listing(1));
  env.observers[0].show(card);
  finishScan(env);
  await tick();
  byClass(card, 'encar-recent-score').handlers.mouseenter();
  const tooltip = env.elements['.encar-recent-tooltip'];
  assert.match(allText(tooltip), /비공개/);
  assert.doesNotMatch(allText(tooltip), /명의 변경 0회|렌트 이력 없음|보험처리 0건/);
  env.elements.dialog.close();
});
