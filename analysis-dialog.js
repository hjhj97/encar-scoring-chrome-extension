/** 점수 배지에서 여는 상세 분석. 시세 비교는 채점용 목록, 전망은 툴팁과 같은 회귀를 사용한다. */
const EncarAnalysis = (() => {
  'use strict';

  const num = n => Math.round(n).toLocaleString('ko-KR');
  const money = n => `${num(n)}만원`;
  const validPrice = price => Number.isFinite(price) && price > 0 && price < 9999;
  const PERIODS = [1, 3, 5];
  const KM_STEP = 30000;

  function median(values) {
    values.sort((a, b) => a - b);
    const i = Math.floor(values.length / 2);
    return values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2;
  }

  /** 현재 등록연도 안에서 주행거리 비교. 연식 비교에는 같은 세대·트림의 모든 등록연도를 쓴다. */
  function compare(samples, registrationYear, byMileage, today = new Date()) {
    const buckets = new Map();
    const seen = new Set();
    for (const item of samples) {
      if (!validPrice(item.price) || (item.id && seen.has(item.id))) continue;
      if (item.year > today.getFullYear() ||
          (item.year === today.getFullYear() && item.month > today.getMonth() + 1)) continue;
      if (byMileage && (item.year !== registrationYear || !Number.isFinite(item.mileage))) continue;
      if (item.id) seen.add(item.id);
      const key = byMileage ? Math.floor(item.mileage / KM_STEP) : item.year;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(item);
    }
    return [...buckets].sort(([a], [b]) => byMileage ? a - b : b - a).map(([key, cars]) => {
      const price = Math.round(median(cars.map(car => car.price)));
      const ages = cars.map(car => today.getFullYear() - car.year + (today.getMonth() + 1 - (car.month || 6.5)) / 12);
      const label = byMileage ? `${key * 3}~${key * 3 + 3}만km` : `${key}년`;
      return { key, label, price, age: Math.max(0, median(ages)), cars };
    });
  }

  function controls(label, key, values, chosen, format, disabled) {
    return `<div class="ea-control" role="group" aria-label="${label}">
      <span>${label}</span><div class="ea-switch">
        ${values.map(value => `<button type="button" data-${key}="${value}"
          aria-pressed="${chosen === value}" ${disabled?.(value) ? 'disabled title="관측된 연식 범위를 벗어납니다"' : ''}>
          ${format(value)}</button>`).join('')}
      </div>
    </div>`;
  }

  function breakdown(price, origin, forecast) {
    if (!(origin > 0) || !validPrice(price)) return '';
    if (origin < price) return `<div class="ea-note">현재 호가가 신차가 ${money(origin)}보다 높아 잔존율을 표시하지 않습니다.</div>`;
    const parts = [
      ['남은 가치', forecast?.price ?? price, 'mint'],
      ...(forecast ? [['예상 감가', forecast.loss, 'gold']] : []),
      ['누적 감가', origin - price, 'gray']
    ];
    return `<div class="ea-origin">
      <div class="ea-row"><b>신차가 ${money(origin)}</b>
        <div class="ea-legend">${parts.map(([label, value, color]) =>
          `<span class="ea-${color}">${label} <b>${(value / origin * 100).toFixed(1)}%</b></span>`).join('')}</div>
      </div>
      <div class="ea-track">${parts.map(([, value, color]) =>
        `<i class="ea-${color}" style="width:${value / origin * 100}%"></i>`).join('')}</div>
    </div>`;
  }

  /** 출고부터 보유 종료까지 같은 시간축에 놓고, 장래 주행 조건은 현재 이후에만 적용한다. */
  function priceTimeline(curve, car, age, years, annualKm, today = new Date()) {
    const elapsed = age * 12;
    const months = years * 12;
    const x = i => 100 * (elapsed + i) / (elapsed + months);
    const origin = Number.isFinite(car.originPrice) && car.originPrice > 0 ? car.originPrice : null;
    const prices = Array.from({ length: months + 1 }, (_, i) => {
      const { totalRate } = EncarDepreciation.project(curve, age, i / 12, annualKm / 10000);
      return car.price * (1 - totalRate);
    });
    const initialPrice = elapsed && origin ? origin : car.price;
    const high = Math.max(car.price, initialPrice);
    const low = Math.min(prices[months], initialPrice);
    const y = p => 14 + (high - p) * 74 / Math.max(high - low, high * 0.12);
    const path = prices.map((price, i) => `${i ? 'L' : 'M'}${x(i)},${y(price)}`).join(' ');
    const spacing = years === 1 ? 6 : 12;
    const marks = [];
    const bands = [];
    const dateLabel = (year, month) => month ? `${year}.${String(month).padStart(2, '0')}` : `${year}년`;
    if (elapsed > 0) {
      marks.push({
        kind: 'origin', label: '출고', date: dateLabel(2000 + car.year, car.month),
        x: 0, y: origin ? y(origin) : null, price: origin
      });
    }
    const firstLoss = prices[0] - prices[12];
    for (let i = 0; i <= months; i += spacing) {
      const date = new Date(today.getFullYear(), today.getMonth() + i, 1);
      const label = !i ? (elapsed ? '현재' : '출고·현재') : i === 6 ? '6개월 후' : `${i / 12}년 후`;
      marks.push({
        kind: i ? 'future' : 'now', label, date: dateLabel(date.getFullYear(), date.getMonth() + 1),
        x: x(i), y: y(prices[i]), price: prices[i],
        mileage: car.mileage > 0 ? car.mileage + annualKm * i / 12 : null
      });
      if (i > 12 && firstLoss >= 1 && prices[i - 12] - prices[i] <= firstLoss * 0.8) {
        bands.push({ left: x(i - 12), width: x(i) - x(i - 12) });
      }
    }
    return { marks, bands, path };
  }

  function priceChart(curve, car, age, years, annualKm, result) {
    const { marks, bands, path } = priceTimeline(curve, car, age, years, annualKm);
    const now = marks.find(mark => mark.kind === 'now');
    const origin = marks[0].kind === 'origin' ? marks[0] : null;
    const describe = mark => `${mark.label} ${mark.date} ${mark.price ? money(mark.price) : '신차가 미상'}`;
    return `<div class="ea-panel ea-chart">
      <div class="ea-row"><b>${years}년 후 예상가</b><span class="ea-note">단위 만원</span></div>
      <div class="ea-price">${num(result.price)}<small>만원</small>
        <span>${result.loss ? '−' : ''}${(result.loss / car.price * 100).toFixed(1)}%</span>
      </div>
      <div class="ea-plot" role="img" aria-label="${marks.map(describe).join(', ')}">
        ${bands.map(band => `<div class="ea-band" style="left:${band.left}%;width:${band.width}%"></div>`).join('')}
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id="ea-fill" x1="0" x2="0" y1="0" y2="1">
            <stop stop-color="currentColor" stop-opacity=".32"/>
            <stop offset="1" stop-color="currentColor" stop-opacity=".01"/>
          </linearGradient></defs>
          ${origin?.price ? `<line x1="0" y1="${origin.y}" x2="${now.x}" y2="${now.y}"
            stroke="#9ab7d7" stroke-width="2" stroke-dasharray="5 5" vector-effect="non-scaling-stroke"/>` : ''}
          <path d="${path} L100,100 L${now.x},100 Z" fill="url(#ea-fill)"/>
          <path d="${path}" fill="none" stroke="currentColor"
            stroke-width="3" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
        </svg>
        ${marks.map(mark => `<div class="ea-mark ea-mark-${mark.kind}"
          style="left:${mark.x}%;--top:${mark.y ?? 14}%;--at:${mark.x * 4}ms">
          <span>${mark.label}<small>${mark.date}</small></span>
          <b>${mark.price ? num(mark.price) : '미상'}</b>${mark.price ? '<i></i>' : ''}
          <span class="ea-point-info" style="transform:translateX(-${mark.x}%)">
            ${describe(mark)}${mark.mileage ? ` · ${num(mark.mileage)}km` : ''}
          </span>
        </div>`).join('')}
      </div>
      ${bands.length ? '<div class="ea-band-key">감가 완화 · 첫해보다 연간 감가액이 20% 이상 적은 구간</div>' : ''}
    </div>`;
  }

  // 짧은 구간에서도 출고·현재·마지막 시점은 남기고 중간 눈금만 줄인다.
  function fitLabels(plot) {
    const gap = 50;
    const now = plot.querySelector('.ea-mark-now');
    const hasOrigin = plot.querySelector('.ea-mark-origin');
    const center = Math.min(plot.clientWidth - gap, Math.max(hasOrigin ? gap : 0, now.offsetLeft));
    now.style.setProperty('--shift', `${center - now.offsetLeft}px`);
    let last = center;
    for (const mark of plot.querySelectorAll('.ea-mark-future:not(:last-child)')) {
      const left = plot.clientWidth * parseFloat(mark.style.left) / 100;
      mark.hidden = left - last < gap || plot.clientWidth - left < gap;
      if (!mark.hidden) last = left;
    }
  }

  function sampleNotice(curve) {
    const warning = EncarDepreciation.sampleWarning(curve);
    return warning ? `<div class="ea-warn">${warning}</div>` : '';
  }

  function forecastView(state) {
    const { car, age, years, annualKm, curve, issue, loading } = state;
    const result = EncarDepreciation.forecast(curve, { age, price: car.price, years, annualKm });
    if (!result) {
      return `<div class="ea-empty" role="status">
        ${loading ? '<i class="ea-spinner"></i>감가곡선을 계산하고 있어요' :
          `<b>감가 예측을 표시할 수 없습니다</b>${issue || '예측에 필요한 연식까지 시세 자료가 없습니다.'}`}
        <button type="button" data-view="year">연식별 시세 보기 →</button>
      </div>${breakdown(car.price, car.originPrice)}`;
    }
    const { loss, monthly, ageLoss, mileageLoss, range } = result;
    const endKm = car.mileage > 0 ? `${num(car.mileage + years * annualKm)}km` : '확인 불가';
    const split = loss ? ageLoss / loss * 100 : 0;
    return `${sampleNotice(curve)}
    <div class="ea-forecast">
      ${priceChart(curve, car, age, years, annualKm, result)}
      <div class="ea-panel ea-cost">
        <b>월평균 감가액</b>
        <div class="ea-price">${monthly.toFixed(1)}<small>만원</small></div>
        <div class="ea-row"><span>${years}년간 예상 감가</span><strong>${money(loss)}</strong></div>
        <div class="ea-row"><span>예상 누적 주행거리</span><strong>${endKm}</strong></div>
        <div class="ea-components">
          <b>감가 요인</b>
          <div class="ea-track">
            <i class="ea-violet" style="width:${split}%"></i>
            <i class="ea-blue" style="width:${loss ? 100 - split : 0}%"></i>
          </div>
          <div class="ea-row"><span class="ea-violet">연식 증가</span><strong>${money(ageLoss)}</strong></div>
          <div class="ea-row"><span class="ea-blue">추가 주행</span><strong>${money(mileageLoss)}</strong></div>
        </div>
      </div>
    </div>
    ${breakdown(car.price, car.originPrice, result)}
    <details class="ea-method">
      <summary>모델 그룹 ${num(curve.sampleCount)}대 기준${range ? ` · 감가 추정 범위 ${num(range[0])}~${money(range[1])}` : ''} · 계산 근거</summary>
      출고 시점은 차량 등록연월 기준입니다. 점선은 신차가와 현재 호가를 연결하며, 실선은 현재 이후의 예상 가격입니다.
      세대·등급별 가격 수준을 구분하고 모델 그룹의 연식별 기울기와 주행거리 효과를 추정했습니다.
      연식 감가를 먼저 적용하고 남은 금액에서 주행 감가를 계산합니다.
      ${range ? '범위는 매물 표본을 다시 뽑아 추정한 감가액의 가운데 90%입니다. 미래 가격을 보장하지 않습니다.' : ''}
      관측 차령 ${curve.minAge.toFixed(1)}~${curve.maxAge.toFixed(1)}년을 넘는 보유 기간은 선택할 수 없습니다.
    </details>`;
  }

  function difference(delta, unit) {
    if (delta === 0) return `이 매물과 ${unit}이 같습니다`;
    return `이 매물보다 ${unit}이 ${money(Math.abs(delta))} ${delta > 0 ? '높습니다' : '낮습니다'}`;
  }

  function comparisonView(state) {
    const { car, view, curve, annualKm, years } = state;
    const byKm = view === 'km';
    const rows = state.rows[view];
    if (!rows.length) {
      return `<div class="ea-empty">${byKm ? '같은 등록연도의 주행거리 자료가 없습니다.' : '비교할 연식별 시세 자료가 없습니다.'}</div>`;
    }
    const current = byKm ? (car.mileage > 0 ? Math.floor(car.mileage / KM_STEP) : null) : 2000 + car.year;
    const index = rows.findIndex(row => row.key === current);
    const selected = state.selection[view] ?? Math.max(0, index);
    const group = rows[selected];
    const max = Math.max(...rows.map(row => row.price));
    const estimate = (age, price) => EncarDepreciation.forecast(curve, { age, price, years, annualKm });
    const projections = byKm ? [] : rows.map(row => estimate(row.age, row.price));
    const currentForecast = estimate(state.age, car.price);
    const selectedForecast = projections[selected];
    const extraKmLoss = curve && validPrice(car.price) ? car.price * (1 - Math.exp(curve.mileageCoef)) : null;
    const examples = group.cars.filter(c => /^\d+$/.test(c.id) && ![car.carId, car.actualCarId].map(String).includes(c.id))
      .sort((a, b) => Math.abs(a.price - group.price) - Math.abs(b.price - group.price)).slice(0, 4);
    const sampleCount = rows.reduce((sum, row) => sum + row.cars.length, 0);
    const basis = car.yearlyMarketData?.trimCluster ? '동일 세대·파워트레인' : '동일 세대·등급';
    const showsPrediction = byKm ? extraKmLoss !== null : projections.some(Boolean);
    return `${showsPrediction ? sampleNotice(curve) : ''}
    <div class="ea-comparison">
      <div class="ea-panel">
        <div class="ea-row"><b>${byKm ? `${2000 + car.year}년 등록 매물` : '등록연도별 시세'}</b>
          <span class="ea-note">${basis} ${num(sampleCount)}대${car.yearlyMarketData.isSampled ? ' · 일부 표본' : ''}</span>
        </div>
        <div class="ea-grid ea-columns">
          <span>${byKm ? '누적 거리' : '등록연도'}</span><span>호가 중앙값</span><span>대수</span>
          ${byKm ? '' : `<span>${years}년 감가</span>`}
        </div>
        ${rows.map(({ key, label, price, cars }, i) => {
          const prediction = projections[i];
          return `<button type="button" class="ea-grid ea-bin" data-bin="${i}" aria-pressed="${selected === i}">
            <span>${label}${current === key ? '<small>현재 구간</small>' : ''}</span>
            <span><i style="width:${100 * price / max}%"></i>${money(price)}</span>
            <span>${cars.length}대</span>${byKm ? '' : `<span>${prediction ? money(prediction.loss) : '—'}</span>`}
          </button>`;
        }).join('')}
        <div class="ea-note">${byKm ? '시작 거리 이상, 끝 거리 미만으로 묶었습니다.' :
          '각 연도의 중간 차령과 호가 중앙값으로 계산했습니다. 예측 자료가 부족하면 — 로 표시합니다.'}</div>
      </div>
      <div class="ea-panel ea-examples">
        <b>${group.label} 호가 중앙값</b>
        <div class="ea-price">${num(group.price)}<small>만원</small></div>
        ${validPrice(car.price) ? `<div>${difference(group.price - car.price, '가격')}</div>` : ''}
        ${currentForecast && selectedForecast
          ? `<div class="ea-note">${difference(selectedForecast.loss - currentForecast.loss, `${years}년 예상 감가액`)}</div>` : ''}
        ${byKm && extraKmLoss !== null
          ? `<div class="ea-note">현재 호가 기준 1만km 추가 주행 시 약 ${money(extraKmLoss)} 하락 추정</div>` : ''}
        ${group.cars.length < 5 ? '<div class="ea-warn">표본이 5대 미만이라 참고만 해주세요.</div>' : ''}
        <div class="ea-components">
          <b>중앙값과 가까운 다른 매물</b>
          ${examples.map(sample => `<a href="https://fem.encar.com/cars/detail/${sample.id}" target="_blank" rel="noopener noreferrer">
            <span>${sample.year}${sample.month ? `.${String(sample.month).padStart(2, '0')}` : ''} · ${sample.mileage === null ? '거리 미상' : `${num(sample.mileage)}km`}</span>
            <strong>${money(sample.price)} ↗</strong></a>`).join('') || '<p>다른 매물 링크가 없습니다.</p>'}
        </div>
      </div>
    </div>`;
  }

  function render(state) {
    const { dialog, view, annualKm, years, curve } = state;
    const pane = dialog.querySelector('.ea-pane');
    const expanded = pane.querySelector('.ea-method')?.open;
    for (const button of dialog.querySelectorAll('[data-tab]')) {
      button.setAttribute('aria-pressed', button.dataset.tab === view);
    }
    const bar = dialog.querySelector('.ea-controls');
    bar.hidden = view === 'km' || !curve || !state.available.length;
    if (!bar.hidden) {
      bar.innerHTML = controls('보유 기간', 'years', PERIODS, years, value => `${value}년`,
        value => !state.available.includes(value)) +
        controls('연간 주행거리', 'km', [10000, 15000, 20000], annualKm, value => `${value / 10000}만km`);
    }
    state.resize.disconnect();
    pane.innerHTML = view === 'forecast' ? forecastView(state) : comparisonView(state);
    const plot = pane.querySelector('.ea-plot');
    if (plot) state.resize.observe(plot);
    const method = pane.querySelector('.ea-method');
    if (expanded && method) method.open = true;
  }

  function open(badge, car, name, age) {
    if (document.querySelector('dialog.encar-analysis[open]')) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'encar-analysis';
    dialog.setAttribute('aria-labelledby', 'ea-heading');
    const samples = car.yearlyMarketData?.samples || [];
    const currentYear = car.year ? 2000 + car.year : null;
    const state = {
      dialog, car, age, years: 3, annualKm: 15000, view: 'forecast',
      resize: new ResizeObserver(([entry]) => fitLabels(entry.target)),
      loading: true, curve: null, available: [], selection: {},
      rows: { year: compare(samples, currentYear, false), km: compare(samples, currentYear, true) }
    };
    dialog.innerHTML = `
      <div class="ea-head">
        <div class="ea-brand">
          <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 3v18h18M7 7l5 5 3-3 6 7m-5 0h5v-5"/>
          </svg>
          <h2 id="ea-heading">상세 정보 분석</h2>
        </div>
        <div class="ea-car"><strong></strong><span></span></div>
        <button type="button" class="ea-close" aria-label="상세 정보 분석 닫기" autofocus>×</button>
      </div>
      <div class="ea-tabs" role="group" aria-label="분석 항목">
        <button type="button" data-tab="forecast">감가 예측</button>
        <button type="button" data-tab="year">연식 비교</button>
        <button type="button" data-tab="km">주행거리 비교</button>
      </div>
      <div class="ea-body">
        <div class="ea-controls"></div>
        <div class="ea-pane" aria-live="polite"></div>
        <div class="ea-foot">판매 중인 매물의 호가 기준입니다. 실제 거래가, 정비비, 세금 및 향후 시장 변동은 반영하지 않습니다.</div>
      </div>`;
    const detail = car.gradeDetailName?.trim();
    const title = [name, detail && !/세부등급\s*없음|없음|^-$|^기타$/.test(detail) ? detail : ''].filter(Boolean).join(' ');
    dialog.querySelector('.ea-car strong').textContent = title || '차량 정보 없음';
    dialog.querySelector('.ea-car span').textContent = [
      currentYear && `${currentYear}년${car.month ? ` ${car.month}월` : ''} 등록`,
      car.mileage > 0 && `${num(car.mileage)}km`,
      validPrice(car.price) && `현재 ${money(car.price)}`
    ].filter(Boolean).join(' · ');

    dialog.addEventListener('close', () => {
      state.resize.disconnect();
      dialog.remove();
      if (badge.isConnected) badge.focus({ preventScroll: true });
    }, { once: true });
    dialog.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      dialog.close();
    });
    dialog.addEventListener('click', event => {
      if (event.target === dialog) {
        const rect = dialog.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right ||
            event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
        return;
      }
      const button = event.target.closest('button');
      if (!button) return;
      if (button.classList.contains('ea-close')) return dialog.close();
      const { tab, view, years, km, bin } = button.dataset;
      if (tab || view) {
        state.view = tab || view;
        dialog.querySelector('.ea-body').scrollTop = 0;
      } else if (years) state.years = Number(years);
      else if (km) state.annualKm = Number(km);
      else if (bin) state.selection[state.view] = Number(bin);
      render(state);
      const key = bin ? 'bin' : km ? 'km' : years ? 'years' : 'tab';
      dialog.querySelector(`[data-${key}][aria-pressed="true"]`)?.focus({ preventScroll: true });
      if (bin && window.matchMedia('(max-width: 850px)').matches) {
        dialog.querySelector('.ea-examples').scrollIntoView({ block: 'nearest' });
      }
    });

    document.body.appendChild(dialog);
    dialog.showModal();
    render(state);
    async function load() {
      if (age === null || !validPrice(car.price) || !car.modelGroupName) {
        state.issue = '등록연월, 모델 또는 현재 호가를 확인할 수 없습니다.';
        return;
      }
      try {
        const { curve, reason } = await EncarDepreciation.fetchCurve(car.modelGroupName);
        state.curve = curve;
        state.issue = reason;
        state.available = PERIODS.filter(years => EncarDepreciation.forecast(curve,
          { age, price: car.price, annualKm: state.annualKm, years }));
        if (!state.available.includes(state.years)) state.years = state.available[0] || 1;
      } catch {
        state.issue = '시세 조회에 실패했습니다. 잠시 후 다시 열어 주세요.';
      }
    }
    load().then(() => {
      if (!dialog.open) return;
      state.loading = false;
      render(state);
    });
  }

  return { open, compare, priceTimeline };
})();
