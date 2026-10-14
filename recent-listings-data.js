/** 메인페이지 신규 광고 조회. 점수/보험 API는 호출하지 않고 기본 정보만 검증한다. */
const EncarRecentListings = (() => {
  const PAGE_SIZE = 20;
  const MAX_SCAN = 500;
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const CACHE_MS = 5 * 60 * 1000;
  const cache = new Map();
  let nextRequestAt = 0;
  let active = false;

  function isHome(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' &&
        ['www.encar.com', 'car.encar.com', 'fem.encar.com'].includes(parsed.hostname) &&
        ['/', '/index.do', '/index.html'].includes(parsed.pathname);
    } catch { return false; }
  }

  /** 시간대 없는 API 시각은 한국 시각. 잘못된 날짜를 다음 달로 넘겨 해석하지 않는다. */
  function registeredAt(value) {
    if (typeof value !== 'string') return NaN;
    const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/i);
    if (!match) return NaN;
    const [, year, month, day, hour, minute, second, zone] = match;
    const maxDay = new Date(Date.UTC(+year, +month, 0)).getUTCDate();
    if (+month < 1 || +month > 12 || +day < 1 || +day > maxDay || +hour > 23 || +minute > 59 || +second > 59) return NaN;
    return Date.parse(zone ? value.trim() : `${value.trim()}+09:00`);
  }

  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, ms);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  /** 요청 시작 간격 700ms. 429는 즉시 중단하고 수동 재시도에도 대기 시간을 적용한다. */
  async function fetchJson(url, signal) {
    await wait(Math.max(0, nextRequestAt - Date.now()), signal);
    nextRequestAt = Date.now() + 700;
    const response = await fetch(url, { signal, credentials: 'omit' });
    if (response.status === 429) {
      const retry = response.headers.get('Retry-After');
      const retryMs = /^\d+(\.\d+)?$/.test(retry || '') ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      nextRequestAt = Date.now() + Math.max(30000, Number.isFinite(retryMs) ? retryMs : 0);
      throw new Error('요청이 많아 조회를 멈췄습니다. 잠시 후 더 보기를 눌러주세요.');
    }
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`조회 실패 (HTTP ${response.status}). 잠시 후 다시 시도해주세요.`);
    return response.json();
  }

  async function vehicle(id, signal) {
    const cached = cache.get(id);
    if (cached && cached.expires > Date.now()) return cached.data;
    const data = await fetchJson(`https://api.encar.com/v1/readside/vehicle/${id}`, signal);
    if (data) {
      if (cache.size >= 500) cache.delete(cache.keys().next().value);
      cache.set(id, { data, expires: Date.now() + CACHE_MS });
    }
    return data;
  }

  function toListing(row, data, asOf) {
    const timestamp = registeredAt(data?.manage?.firstAdvertisedDateTime);
    if (!Number.isFinite(timestamp) || timestamp > asOf || timestamp < asOf - WEEK_MS) return null;
    const id = String(data.vehicleId || row.Id);
    if (!/^\d+$/.test(id)) return null;
    const parts = [row.Manufacturer, row.Model, row.Badge, row.BadgeDetail]
      .filter(part => part && !/세부등급\s*없음|^없음$|^-$/.test(String(part)));
    return {
      id,
      imageUrl: photoUrl(row, data),
      // 이미 조회한 기본 응답에서 채점에 필요한 필드만 전달한다. 판매자 연락처 등은 제외한다.
      scoreVehicle: {
        vehicleId: id, vehicleNo: data.vehicleNo, category: data.category,
        advertisement: data.advertisement, spec: data.spec, condition: data.condition,
        options: data.options, manage: data.manage,
        partnership: { diag2Partnered: data.partnership?.diag2Partnered }
      },
      title: parts.join(' '),
      price: data.advertisement?.price ?? row.Price ?? null,
      yearMonth: data.category?.yearMonth || String(row.Year || ''),
      mileage: data.spec?.mileage ?? row.Mileage ?? null,
      fuel: row.FuelType || '',
      region: row.OfficeCityState || '',
      sellType: row.SellType || '',
      registeredAt: timestamp,
      reRegistered: data.manage?.reRegistered === true
    };
  }

  /** 검색 응답의 대표 사진. 임의 호스트·스크립트 URL은 카드에 넣지 않는다. */
  function photoUrl(row, data) {
    const detailPhotos = Array.isArray(data.photos) ? data.photos : [];
    const photos = Array.isArray(row.Photos) ? row.Photos : [];
    const candidates = [detailPhotos.find(photo => photo.code === '001')?.path,
      photos.find(photo => photo.type === '001')?.location,
      ...detailPhotos.filter(photo => photo.type === 'OUTER').map(photo => photo.path),
      ...photos.map(photo => photo.location), row.Photo ? `${row.Photo}001.jpg` : null];
    for (const path of candidates) {
      if (typeof path !== 'string') continue;
      try {
        const url = new URL(path, 'https://ci.encar.com');
        if (url.protocol === 'https:' && url.hostname === 'ci.encar.com' &&
            !url.username && !url.password && !url.port && /^\/carpicture[\w/.-]+\.(jpe?g|png|webp)$/i.test(url.pathname)) return url.href;
      } catch { /* 다음 사진 후보 확인 */ }
    }
    return '';
  }

  /** 한 번에 20개 후보만 확인. 오래된 광고가 나와도 전체 검색 종료로 간주하지 않는다. */
  async function scan({ offset, asOf, signal, progress }) {
    if (!Number.isInteger(offset) || offset < 0 || offset >= MAX_SCAN ||
        !Number.isFinite(asOf) || asOf > Date.now() || asOf < Date.now() - WEEK_MS) {
      throw new Error('조회 기준이 만료되었습니다. 새로 조회해주세요.');
    }
    if (active) throw new Error('다른 신규 매물 조회가 진행 중입니다. 잠시 후 다시 시도해주세요.');
    active = true;
    try {
      const url = new URL('https://api.encar.com/search/car/list/general');
      // 복제 광고를 검색 단계에서 제외한다. 실제 ID로도 화면에서 중복을 제거한다.
      url.searchParams.set('q', '(And.Hidden.N._.CarType.A._.ServiceCopyCar.ORIGINAL.)');
      url.searchParams.set('sr', `|CreatedDate|${offset}|${PAGE_SIZE}`);
      url.searchParams.set('count', 'true');
      const page = await fetchJson(url.href, signal);
      if (!page || !Array.isArray(page.SearchResults) || !Number.isFinite(page.Count)) {
        throw new Error('매물 목록을 확인할 수 없습니다. 다시 시도해주세요.');
      }
      const rows = page.SearchResults.slice(0, PAGE_SIZE);
      if (!rows.length && offset < page.Count) throw new Error('목록이 비어 있어 조회를 멈췄습니다. 새로 조회해주세요.');
      let nextOffset = offset;
      for (const row of rows) {
        if (signal.aborted) throw signal.reason;
        const validId = /^\d+$/.test(String(row.Id));
        const data = validId ? await vehicle(String(row.Id), signal) : null;
        const unknown = !Number.isFinite(registeredAt(data?.manage?.firstAdvertisedDateTime));
        const listing = data ? toListing(row, data, asOf) : null;
        nextOffset++;
        progress({ nextOffset, listing, unknown, totalCandidates: page.Count, asOf });
      }
      return {
        nextOffset, asOf, totalCandidates: page.Count,
        hasMore: nextOffset < page.Count && nextOffset < MAX_SCAN,
        limited: nextOffset >= MAX_SCAN && nextOffset < page.Count
      };
    } finally { active = false; }
  }

  // UI의 연결을 끊으면 현재 네트워크 요청과 대기를 취소한다. 닫힌 창에서 크롤링을 계속하지 않는다.
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'encar-recent-listings') return;
    if (!isHome(port.sender?.url)) { port.disconnect(); return; }
    let controller;
    let disconnected = false;
    port.onDisconnect.addListener(() => { disconnected = true; controller?.abort(); });
    port.onMessage.addListener(async message => {
      if (disconnected || controller || message?.type !== 'LOAD') return;
      controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new Error('조회 시간이 길어 중단했습니다. 더 보기로 이어서 확인해주세요.')), 25000);
      const post = value => { if (!disconnected) port.postMessage(value); };
      try {
        const result = await scan({
          offset: message.offset,
          asOf: message.asOf || Date.now(),
          signal: controller.signal,
          progress: data => post({ type: 'PROGRESS', data })
        });
        post({ type: 'DONE', data: result });
      } catch (error) {
        post({ type: 'ERROR', retryAt: nextRequestAt > Date.now() + 1000 ? nextRequestAt : 0,
          message: error?.message || '조회에 실패했습니다. 다시 시도해주세요.' });
      } finally { clearTimeout(timeout); }
    });
  });

  return { isHome, registeredAt, toListing, scan };
})();
