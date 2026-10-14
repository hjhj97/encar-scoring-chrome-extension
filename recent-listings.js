/** 엔카 홈 전용 최근 7일 광고 모음. 홈 진입 시에는 API를 호출하지 않는다. */
(() => {
  'use strict';
  if (!['www.encar.com', 'car.encar.com', 'fem.encar.com'].includes(location.hostname) ||
      !['/', '/index.do', '/index.html'].includes(location.pathname) ||
      document.getElementById('encar-recent-root')) return;

  const root = document.createElement('div');
  root.id = 'encar-recent-root';
  // API 문자열은 아래에서 textContent로만 넣는다.
  root.innerHTML = `
    <button type="button" class="encar-recent-launch" aria-haspopup="dialog">
      <span class="encar-recent-new" aria-hidden="true">N</span> 최근 7일 매물
    </button>
    <dialog class="encar-recent-dialog" aria-labelledby="encar-recent-title">
      <header class="encar-recent-header">
        <div>
          <h2 id="encar-recent-title">최근 7일 등록 매물</h2>
          <p>현재 판매 중 · 재등록 광고 포함 · 복제 광고 제외</p>
        </div>
        <button type="button" class="encar-recent-close" aria-label="최근 매물 창 닫기">×</button>
      </header>
      <div class="encar-recent-toolbar">
        <strong class="encar-recent-count">확인된 매물 0대</strong>
        <button type="button" class="encar-recent-refresh">새로 조회</button>
      </div>
      <p class="encar-recent-period"></p>
      <p class="encar-recent-notice">등록일순 검색 후보의 광고 등록 시각을 20건씩 확인합니다. 아래 결과는 확인한 범위이며, 최근 7일 전체 매물 수가 아닙니다.</p>
      <div class="encar-recent-results"></div>
      <footer class="encar-recent-footer">
        <p class="encar-recent-status" role="status" aria-live="polite"></p>
        <button type="button" class="encar-recent-more">다음 후보 20건 확인</button>
      </footer>
      <div id="encar-recent-score-tooltip" class="encar-recent-tooltip" role="tooltip" popover="manual" hidden></div>
    </dialog>`;
  document.body.appendChild(root);

  const find = selector => root.querySelector(selector);
  const launch = find('.encar-recent-launch');
  const dialog = find('dialog');
  const results = find('.encar-recent-results');
  const status = find('.encar-recent-status');
  const more = find('.encar-recent-more');
  const refresh = find('.encar-recent-refresh');
  const tooltip = find('.encar-recent-tooltip');
  const entries = new Map();
  const cards = new Map();
  let weights = null;
  let weightsLoading = null;
  let weightsRevision = 0;
  let scoreController = null;
  let scorePausedUntil = 0;
  let port = null;
  let busy = false;
  let offset = 0;
  let unknown = 0;
  let asOf = 0;
  let hasMore = true;
  let started = false;
  let tooltipEntry = null;
  let hoveredBadge = null;
  let tooltipHovered = false;
  let tooltipHideTimer = null;

  const dateLabel = timestamp => new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
  }).format(timestamp);
  const numberLabel = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value.toLocaleString('ko-KR') : null;

  // 화면에 들어온 카드만 채점한다. 스크롤 밖의 카드는 추가 API를 호출하지 않는다.
  const visibility = new IntersectionObserver(changes => {
    for (const change of changes) {
      const entry = cards.get(change.target.dataset.carId);
      if (entry) entry.visible = change.isIntersecting;
    }
    scoreNext();
  }, { root: dialog, threshold: 0.05 });

  async function loadWeights() {
    if (weights) return;
    if (!weightsLoading) {
      const revision = weightsRevision;
      weightsLoading = chrome.storage.local.get(['weights']).then(result => {
        if (revision === weightsRevision) weights = { ...EncarScoring.DEFAULT_WEIGHTS, ...result.weights };
      }).finally(() => { weightsLoading = null; });
    }
    await weightsLoading;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.weights) return;
    weightsRevision++;
    weights = { ...EncarScoring.DEFAULT_WEIGHTS, ...changes.weights.newValue };
    for (const entry of cards.values()) if (entry.data) paintScore(entry);
  });

  function paintScore(entry) {
    const score = EncarScoring.calculateScore(entry.data, weights);
    entry.score = score;
    entry.badge.dataset.state = 'ready';
    entry.grade.textContent = score.grade;
    entry.points.textContent = `${score.total}점`;
    entry.badge.style.background = EncarScoring.getGradeGradient(score.grade);
    entry.badge.setAttribute('aria-label', `${score.grade}등급 ${score.total}점, 상세 정보`);
    if (tooltipEntry === entry) renderTooltip();
  }

  function scoreStatus(entry, state, label) {
    entry.badge.dataset.state = state;
    entry.grade.textContent = '—';
    entry.points.textContent = label;
    entry.statusLabel = label;
    entry.badge.setAttribute('aria-label', `점수 ${label}, 상세 정보`);
    if (tooltipEntry === entry) renderTooltip();
  }

  /** 카드 채점 시 받은 데이터만 표시한다. 마우스를 올려도 네트워크 요청은 늘어나지 않는다. */
  function renderTooltip() {
    const entry = tooltipEntry;
    if (!entry) return;
    const node = (tag, className, text) => {
      const element = document.createElement(tag);
      element.className = className;
      element.textContent = text;
      return element;
    };
    tooltip.replaceChildren();
    tooltip.append(node('strong', 'encar-recent-tooltip-title', entry.item.title || '차량 정보'));
    if (!entry.data || !entry.score) {
      tooltip.append(node('p', 'encar-recent-tooltip-note', entry.state === 'error'
        ? entry.error || '점수 정보를 확인할 수 없습니다. 새로 조회해주세요.'
        : entry.state === 'loading' ? '차량 정보를 확인하고 점수를 계산하고 있습니다.'
          : '목록 확인이 끝나면 화면에 보이는 카드부터 점수를 계산합니다.'));
      positionTooltip();
      return;
    }
    const data = entry.data;
    const score = entry.score;
    const summary = node('p', 'encar-recent-tooltip-summary', `${score.grade}등급 · ${score.total}점`);
    summary.style.color = EncarScoring.getGradeColor(score.grade);
    tooltip.append(summary);
    const amount = value => numberLabel(value) ?? '정보 없음';
    const points = value => Number.isFinite(value) ? String(Math.round(value * 10) / 10) : '—';
    function section(label, key, lines) {
      const block = document.createElement('section');
      block.className = 'encar-recent-tooltip-section';
      const heading = document.createElement('div');
      heading.className = 'encar-recent-tooltip-row';
      heading.append(node('span', '', label), node('b', '', `${points(score.breakdown[key])}/${points(weights[key])}`));
      block.append(heading);
      for (const line of lines.filter(Boolean)) block.append(node('p', 'encar-recent-tooltip-detail', line));
      tooltip.append(block);
    }
    section('🚗 사고/보험이력', 'accident', data.isInsurancePrivate ? ['조회 불가 · 비공개'] : [
      Number.isFinite(data.insuranceCount) ? `보험처리 ${data.insuranceCount}건` : '보험이력 확인 불가',
      data.myDamageCount > 0 ? `내차피해 ${data.myDamageCount}회 · ${amount(Math.round(data.myDamageAmount / 10000))}만원` : '',
      data.otherDamageCount > 0 ? `타차가해 ${data.otherDamageCount}회 · ${amount(Math.round(data.otherDamageAmount / 10000))}만원` : '',
      data.hasUnavailablePeriod ? '정보제공 불가기간 있음' : ''
    ]);
    const ym = String(entry.item.yearMonth || '');
    section('📏 주행거리', 'mileage', [
      [ /^\d{6}$/.test(ym) ? `${ym.slice(0, 4)}년 ${ym.slice(4, 6)}월식` : '',
        Number.isFinite(data.mileage) ? `${amount(data.mileage)}km` : '주행거리 정보 없음' ].filter(Boolean).join(' · ')
    ]);
    const average = EncarScoring.getYearlyPricePoint(data);
    const difference = average && data.price > 0 ? Math.round((data.price / average.avgPrice - 1) * 100) : null;
    section('💰 가격', 'price', [
      data.price > 0 ? `${entry.item.sellType && entry.item.sellType !== '일반' ? `${entry.item.sellType} 광고 표시가 ` : ''}${amount(data.price)}만원${data.originPrice > 0 ? ` · 신차가 ${amount(data.originPrice)}만원` : ''}` : '가격 정보 없음',
      average ? `동일 연식 평균 ${amount(average.avgPrice)}만원${difference !== null ? ` · 평균 대비 ${difference > 0 ? '+' : ''}${difference}%` : ''}` : '동일 연식 평균가 정보 없음'
    ]);
    const repairs = [data.hasReplacement && '교환', data.hasWelding && '판금', data.hasCorrosion && '부식'].filter(Boolean);
    section('🔧 성능점검', 'inspection', data.isInspectionPrivate ? ['조회 불가 · 비공개'] : [
      data.hasInspection ? repairs.length ? `성능점검표: ${repairs.join(' · ')}` : '성능점검표: 수리 표시 없음' : '성능점검표 없음',
      data.hasDiagnosis ? [data.diagnosisTier === 'PLUSPLUS' ? '엔카진단++' : data.diagnosisTier === 'PLUS' ? '엔카진단+' : '엔카진단',
        data.diagFrameReplacement && '프레임 교환', data.diagPanelReplacement && '외판 교환'].filter(Boolean).join(' · ') : '엔카진단 미적용'
    ]);
    section('📋 렌트이력', 'rental', data.isInsurancePrivate ? ['보험이력 비공개 · 확인 불가'] : [
      typeof data.hasRentalHistory === 'boolean' ? data.hasRentalHistory ? '렌트 이력 있음' : '렌트 이력 없음' : '렌트 이력 확인 불가',
      data.hasUsageChange ? '용도 변경 이력 있음' : ''
    ]);
    section('👤 소유주 변경', 'ownerChanges', [data.isInsurancePrivate ? '보험이력 비공개 · 확인 불가'
      : Number.isFinite(data.ownerChangeCount) ? `명의 변경 ${data.ownerChangeCount}회 (원본 이력)` : '소유주 이력 확인 불가']);
    if (score.penalties?.length) {
      tooltip.append(node('p', 'encar-recent-tooltip-penalty', score.penalties.map(penalty => `${penalty.label} −${penalty.points}점`).join(' · ')));
    }
    positionTooltip();
  }

  /** 팝오버는 dialog/card의 overflow에 잘리지 않으며, 모든 위치는 뷰포트 안으로 제한한다. */
  function positionTooltip() {
    if (!tooltipEntry || tooltip.hidden) return;
    const badge = tooltipEntry.badge.getBoundingClientRect();
    const bounds = dialog.getBoundingClientRect();
    if (badge.bottom <= bounds.top || badge.top >= bounds.bottom) { hideTooltip(); return; }
    const viewport = window.visualViewport;
    const leftEdge = (viewport?.offsetLeft || 0) + 16;
    const topEdge = (viewport?.offsetTop || 0) + 16;
    const rightEdge = leftEdge + (viewport?.width || window.innerWidth) - 32;
    const bottomEdge = topEdge + (viewport?.height || window.innerHeight) - 32;
    tooltip.style.maxWidth = `${rightEdge - leftEdge}px`;
    tooltip.style.maxHeight = `${bottomEdge - topEdge}px`;
    const size = tooltip.getBoundingClientRect();
    const preferredLeft = badge.right + 12 + size.width <= rightEdge ? badge.right + 12 : badge.left - size.width - 12;
    tooltip.style.left = `${Math.max(leftEdge, Math.min(preferredLeft, rightEdge - size.width))}px`;
    tooltip.style.top = `${Math.max(topEdge, Math.min(badge.top - 24, bottomEdge - size.height))}px`;
  }

  function showTooltip(entry) {
    if (!dialog.open) return;
    clearTimeout(tooltipHideTimer);
    tooltipEntry?.badge.removeAttribute('aria-describedby');
    tooltipEntry = entry;
    entry.badge.setAttribute('aria-describedby', 'encar-recent-score-tooltip');
    tooltip.hidden = false;
    if (tooltip.showPopover && !tooltip.matches(':popover-open')) tooltip.showPopover();
    renderTooltip();
  }

  function hideTooltip() {
    clearTimeout(tooltipHideTimer);
    tooltipEntry?.badge.removeAttribute('aria-describedby');
    tooltipEntry = null;
    tooltipHovered = false;
    if (tooltip.hidePopover && tooltip.matches(':popover-open')) tooltip.hidePopover();
    tooltip.hidden = true;
  }

  function scheduleTooltipHide() {
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = setTimeout(() => {
      if (tooltipEntry && !tooltipHovered && hoveredBadge !== tooltipEntry && document.activeElement !== tooltipEntry.badge) hideTooltip();
    }, 150);
  }

  function bindTooltip(entry) {
    entry.badge.addEventListener('mouseenter', () => { hoveredBadge = entry; showTooltip(entry); });
    entry.badge.addEventListener('mouseleave', () => { hoveredBadge = null; scheduleTooltipHide(); });
    entry.badge.addEventListener('focus', () => showTooltip(entry));
    entry.badge.addEventListener('blur', scheduleTooltipHide);
    entry.badge.addEventListener('click', () => showTooltip(entry));
  }

  tooltip.addEventListener('mouseenter', () => { tooltipHovered = true; clearTimeout(tooltipHideTimer); });
  tooltip.addEventListener('mouseleave', () => { tooltipHovered = false; scheduleTooltipHide(); });
  dialog.addEventListener('scroll', positionTooltip);
  window.addEventListener('resize', positionTooltip);
  window.visualViewport?.addEventListener('resize', positionTooltip);
  window.visualViewport?.addEventListener('scroll', positionTooltip);
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !tooltipEntry) return;
    event.preventDefault();
    event.stopPropagation();
    hideTooltip();
  });
  document.addEventListener('pointerdown', event => {
    if (tooltipEntry && !tooltip.contains(event.target) && !tooltipEntry.badge.contains(event.target)) hideTooltip();
  });

  function waitForScoreRequest(ms, signal) {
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

  /** 목록 확인과 겹치지 않게 보이는 카드 한 대씩 채점. 실패한 API를 정상 데이터로 채점하지 않는다. */
  async function scoreNext() {
    if (!dialog.open || busy || scoreController || Date.now() < scorePausedUntil) return;
    const entry = [...cards.values()].find(card => card.visible && card.state === 'idle');
    if (!entry) return;
    const controller = new AbortController();
    scoreController = controller;
    entry.state = 'loading';
    scoreStatus(entry, 'loading', '계산 중');
    const timeout = setTimeout(() => controller.abort(new Error('점수 조회 시간 초과')), 20000);
    let nextRequestAt = Date.now() + 700;
    const request = async url => {
      const delay = Math.max(0, nextRequestAt - Date.now());
      nextRequestAt = Math.max(Date.now(), nextRequestAt) + 700;
      await waitForScoreRequest(delay, controller.signal);
      const response = await fetch(url, { signal: controller.signal, credentials: 'omit', headers: { Accept: 'application/json' } });
      if (response.status === 429) {
        const retry = response.headers.get('Retry-After');
        const retryMs = /^\d+(\.\d+)?$/.test(retry || '') ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
        scorePausedUntil = Date.now() + Math.max(30000, Number.isFinite(retryMs) ? retryMs : 0);
        throw new Error('요청 제한으로 점수 조회를 멈췄습니다. 잠시 후 창을 다시 열어주세요.');
      }
      // 없는 보험/점검/진단 자료는 기존 채점의 미공개·자료 없음 규칙을 따른다.
      if (response.status === 404 && !url.includes('/search/')) return null;
      if (!response.ok) throw new Error(`점수 조회 실패 (HTTP ${response.status})`);
      return response.json();
    };
    try {
      await loadWeights();
      if (controller.signal.aborted) throw controller.signal.reason;
      const data = await DetailParser.fetchListingScoreData(entry.item.scoreVehicle, request);
      if (controller.signal.aborted) throw controller.signal.reason;
      entry.data = data;
      entry.state = 'ready';
      paintScore(entry);
    } catch (error) {
      // 닫기/새 목록 조회로 취소한 카드는 다음에 보일 때 이어서 채점한다.
      entry.state = controller.signal.reason?.name === 'AbortError' || !dialog.open || busy || cards.get(entry.item.id) !== entry ? 'idle' : 'error';
      entry.error = entry.state === 'error' ? error?.message || '점수 정보를 확인할 수 없습니다.' : null;
      scoreStatus(entry, entry.state, entry.state === 'idle' ? '대기' : '확인 불가');
    } finally {
      clearTimeout(timeout);
      controller.abort();
      scoreController = null;
      // 취소된 시세 Promise가 캐시에서 빠진 다음 다음 카드를 시작한다.
      setTimeout(scoreNext, 0);
    }
  }

  function setBusy(value) {
    busy = value;
    refresh.disabled = value;
    more.disabled = value || !hasMore;
    more.textContent = value ? '등록 시각 확인 중…' : '다음 후보 20건 확인';
    results.setAttribute('aria-busy', String(value));
  }

  function render() {
    find('.encar-recent-count').textContent = `확인된 매물 ${entries.size.toLocaleString('ko-KR')}대`;
    // 사진·관찰자·채점 상태를 유지하기 위해 기존 카드를 재생성하지 않는다.
    const ordered = [];
    if (!entries.size) {
      const empty = document.createElement('p');
      empty.className = 'encar-recent-empty';
      empty.textContent = busy ? '최근 등록 매물을 찾고 있습니다…' :
        `현재까지 확인한 후보에서는 최근 7일 매물을 찾지 못했습니다.${hasMore ? ' 더 보기로 이어서 확인할 수 있습니다.' : ''}`;
      ordered.push(empty);
    }
    for (const item of [...entries.values()].sort((a, b) => b.registeredAt - a.registeredAt)) {
      if (!/^\d+$/.test(item.id)) continue;
      if (cards.has(item.id)) {
        ordered.push(cards.get(item.id).element);
        continue;
      }
      const card = document.createElement('article');
      card.className = 'encar-recent-card';
      card.dataset.carId = item.id;
      const link = document.createElement('a');
      link.className = 'encar-recent-card-link';
      link.href = `https://fem.encar.com/cars/detail/${item.id}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const photo = document.createElement('div');
      photo.className = 'encar-recent-photo';
      const placeholder = document.createElement('span');
      placeholder.className = 'encar-recent-photo-placeholder';
      placeholder.textContent = '차량 사진 준비 중';
      photo.append(placeholder);
      if (/^https:\/\/ci\.encar\.com\/carpicture[\w/.-]+\.(?:jpe?g|png|webp)(?:\?[^\s]*)?$/i.test(item.imageUrl || '')) {
        const image = document.createElement('img');
        image.alt = `${item.title || '차량'} 사진`;
        image.loading = 'lazy';
        image.decoding = 'async';
        image.referrerPolicy = 'no-referrer';
        image.addEventListener('error', () => { image.hidden = true; placeholder.textContent = '사진을 불러올 수 없습니다'; });
        image.src = item.imageUrl;
        photo.append(image);
      } else {
        placeholder.textContent = '등록된 사진이 없습니다';
      }
      const info = document.createElement('div');
      info.className = 'encar-recent-info';
      const title = document.createElement('strong');
      title.className = 'encar-recent-model';
      title.textContent = item.title || '차량 정보 확인';
      const specs = document.createElement('span');
      specs.className = 'encar-recent-specs';
      const ym = String(item.yearMonth);
      const year = /^\d{6}$/.test(ym) ? `${ym.slice(2, 4)}/${ym.slice(4, 6)}식` : '';
      const mileage = numberLabel(item.mileage);
      specs.textContent = [year, mileage != null ? `${mileage}km` : '', item.fuel, item.region].filter(Boolean).join(' · ');
      const price = document.createElement('b');
      price.className = 'encar-recent-price';
      const amount = numberLabel(item.price);
      const specialSale = item.sellType && item.sellType !== '일반' ? `${item.sellType} · 광고 표시가 ` : '';
      price.textContent = `${specialSale}${amount != null && item.price > 0 ? `${amount}만원` : '가격 확인 필요'}`;
      const registered = document.createElement('span');
      registered.className = 'encar-recent-date';
      registered.textContent = `${dateLabel(item.registeredAt)} 등록${item.reRegistered ? ' · 재등록' : ''}`;
      const badge = document.createElement('button');
      badge.type = 'button';
      badge.className = 'encar-recent-score';
      const grade = document.createElement('span');
      grade.className = 'encar-recent-grade';
      const points = document.createElement('span');
      points.className = 'encar-recent-points';
      badge.append(grade, points);
      info.append(title, specs, price, registered);
      link.append(photo, info);
      card.append(link, badge);
      const entry = { item, element: card, badge, grade, points, state: 'idle', visible: false, data: null };
      cards.set(item.id, entry);
      bindTooltip(entry);
      scoreStatus(entry, 'idle', '대기');
      visibility.observe(card);
      ordered.push(card);
    }
    // 순서가 바뀐 경우에만 DOM을 이동해 이미지 재로드/깜빡임을 피한다.
    ordered.forEach((element, index) => {
      if (results.children[index] !== element) results.insertBefore(element, results.children[index] || null);
    });
    while (results.children.length > ordered.length) results.lastElementChild.remove();
    scoreNext();
  }

  function progressText() {
    return `후보 ${offset.toLocaleString('ko-KR')}건 확인${unknown ? ` · 날짜 미확인 ${unknown}건 제외` : ''}`;
  }

  function finish(connection, text) {
    if (port !== connection) return;
    port = null;
    connection.disconnect();
    setBusy(false);
    render();
    status.textContent = `${progressText()} · ${text}`;
  }

  function load() {
    if (busy || !hasMore) return;
    if (Date.now() < scorePausedUntil) {
      status.textContent = '요청 제한으로 잠시 쉬고 있습니다. 잠시 후 다시 조회해주세요.';
      return;
    }
    if (!asOf) asOf = Date.now();
    started = true;
    find('.encar-recent-period').textContent = `${dateLabel(asOf - 7 * 24 * 60 * 60 * 1000)} ~ ${dateLabel(asOf)} (한국 시간, 168시간)`;
    setBusy(true);
    scoreController?.abort();
    render();
    status.textContent = `${progressText()} · 등록 시각 확인 중…`;
    try {
      const connection = chrome.runtime.connect({ name: 'encar-recent-listings' });
      port = connection;
      connection.onMessage.addListener(message => {
        if (port !== connection) return;
        if (message.type === 'PROGRESS') {
          offset = message.data.nextOffset;
          if (message.data.unknown) unknown++;
          if (message.data.listing) entries.set(message.data.listing.id, message.data.listing);
          render();
          status.textContent = `${progressText()} · 등록 시각 확인 중…`;
        } else if (message.type === 'DONE') {
          offset = message.data.nextOffset;
          hasMore = message.data.hasMore;
          finish(connection, message.data.limited ? '요청 보호를 위해 500건에서 멈췄습니다.' :
            hasMore ? '더 보기로 이어서 확인할 수 있습니다.' : '검색 후보 확인이 끝났습니다.');
        } else if (message.type === 'ERROR') {
          scorePausedUntil = Math.max(scorePausedUntil, message.retryAt || 0);
          finish(connection, message.message);
        }
      });
      connection.onDisconnect.addListener(() => {
        const error = chrome.runtime.lastError;
        if (port !== connection) return;
        port = null;
        setBusy(false);
        render();
        status.textContent = `${progressText()} · ${error ? '확장 연결이 끊겼습니다. 확장을 다시 로드했다면 페이지도 새로고침해주세요.' : '연결이 종료되었습니다. 다시 시도해주세요.'}`;
      });
      connection.postMessage({ type: 'LOAD', offset, asOf });
    } catch {
      port?.disconnect();
      port = null;
      setBusy(false);
      render();
      status.textContent = '확장 연결을 확인할 수 없습니다. 페이지를 새로고침해주세요.';
    }
  }

  launch.addEventListener('click', () => {
    dialog.showModal();
    if (!started) load();
    else scoreNext();
  });
  find('.encar-recent-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    hideTooltip();
    scoreController?.abort();
    const connection = port;
    port = null;
    connection?.disconnect();
    if (busy) {
      setBusy(false);
      render();
      status.textContent = `${progressText()} · 조회를 중지했습니다. 더 보기로 이어서 확인할 수 있습니다.`;
    }
    launch.focus();
  });
  more.addEventListener('click', load);
  refresh.addEventListener('click', () => {
    if (busy) return;
    hideTooltip();
    scoreController?.abort();
    visibility.disconnect();
    cards.clear();
    entries.clear();
    offset = 0;
    unknown = 0;
    asOf = 0;
    hasMore = true;
    load();
  });
})();
