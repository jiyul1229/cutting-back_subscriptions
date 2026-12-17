// 코어 엔진(최지율 담당) — UI/저장소에 의존하지 않는 순수 함수만 둔다.
// 화면은 이 함수들의 결과만 받아 그린다. 로직을 바꿔도 UI 코드는 안 바뀌어야 함.

import type { AppNotification, LowUsageWarning, Settings, Subscription, UsageLog } from './types';

const DAY = 24 * 60 * 60 * 1000;

/** 나눠 내는 인원(나 포함). 값이 없던 예전 데이터는 혼자 쓰는 것으로 본다 */
export function splitCountOf(s: Subscription): number {
  return Math.max(1, Math.floor(s.splitCount ?? 1));
}

/** 1회 결제 금액 중 내 몫. 총액·분석·이용 단가는 모두 이 금액 기준이다 */
export function myAmount(s: Subscription): number {
  return Math.round(s.amount / splitCountOf(s));
}

/** 월 환산 금액 (내 몫 기준) */
export function monthlyAmount(s: Subscription): number {
  return s.cycle === 'yearly' ? Math.round(myAmount(s) / 12) : myAmount(s);
}

export function totalMonthly(subs: Subscription[]): number {
  return subs.reduce((sum, s) => sum + monthlyAmount(s), 0);
}

export function totalYearly(subs: Subscription[]): number {
  return subs.reduce(
    (sum, s) => sum + (s.cycle === 'yearly' ? myAmount(s) : myAmount(s) * 12),
    0,
  );
}

function clampDay(year: number, month0: number, day: number): Date {
  const last = new Date(year, month0 + 1, 0).getDate();
  return new Date(year, month0, Math.min(day, last));
}

/** 오늘 이후(오늘 포함) 가장 가까운 결제일 */
export function nextBillingDate(s: Subscription, today = new Date()): Date {
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (s.cycle === 'monthly') {
    const thisMonth = clampDay(t.getFullYear(), t.getMonth(), s.billingDay);
    return thisMonth >= t
      ? thisMonth
      : clampDay(t.getFullYear(), t.getMonth() + 1, s.billingDay);
  }
  const m0 = (s.billingMonth ?? 1) - 1;
  const thisYear = clampDay(t.getFullYear(), m0, s.billingDay);
  return thisYear >= t ? thisYear : clampDay(t.getFullYear() + 1, m0, s.billingDay);
}

/** PRD F4: 해지 권장 기간 = [다음 결제일 - daysBefore, 다음 결제일 - 1일] */
export function cancelWindow(s: Subscription, today = new Date(), daysBefore = 5) {
  const due = nextBillingDate(s, today);
  return {
    due,
    start: new Date(due.getTime() - daysBefore * DAY),
    end: new Date(due.getTime() - DAY),
  };
}

export function usageCount(
  logs: UsageLog[],
  subscriptionId: string,
  days: number,
  today = new Date(),
): number {
  const from = today.getTime() - days * DAY;
  return logs.filter(
    (l) => l.subscriptionId === subscriptionId && new Date(l.at).getTime() >= from,
  ).length;
}

/** PRD F2: 화면에 보여줄 이용 횟수 요약 (최근 30일·90일, 마지막 이용일) */
export function usageSummary(logs: UsageLog[], subscriptionId: string, today = new Date()) {
  const mine = logs
    .filter((l) => l.subscriptionId === subscriptionId)
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  return {
    last30: usageCount(mine, subscriptionId, 30, today),
    last90: usageCount(mine, subscriptionId, 90, today),
    lastAt: mine[0] ? new Date(mine[0].at) : null,
    /** 최신순 */
    logs: mine,
  };
}

// TODO(코어 엔진): 메모 텍스트 부정 신호 분석(LLM/키워드), F6 민감도 조정 반영
const NEGATIVE_KEYWORDS = ['안 봄', '안봄', '재미없', '안 씀', '안씀', '해지'];

/**
 * 저이용 판단 기준.
 * minObservationDays: 등록 후 이 기간이 지나야 경고한다. 0이면 등록 직후부터 경고한다
 * (지금은 체크인 기록을 바로 확인할 수 있도록 0. 실서비스에서는 30 정도로 올릴 것).
 */
export const LOW_USAGE_RULE = { maxUses: 2, minObservationDays: 0 };

/** 저이용 경고의 대표 문구 (알림·분석·홈 화면이 같은 문구를 쓴다) */
export const LOW_USAGE_MESSAGE = '이용이 적어요. 해지를 고려해 보세요';

/** PRD F3 초안: 90일 이용 0~2회 → 후보, 메모 부정 신호는 보조 근거 */
export function detectLowUsage(
  subs: Subscription[],
  logs: UsageLog[],
  today = new Date(),
  opts = LOW_USAGE_RULE,
): LowUsageWarning[] {
  return subs
    .filter((s) => s.trackUsage && s.decision !== 'cancel')
    // TODO(코어 엔진): 관찰 기간 < 90일일 때 이용 횟수를 기간 비율로 보정할지 결정
    // 관찰 기간 0이면 나이를 보지 않는다 (today가 0시로 잘려 들어오면 오늘 등록분이 음수가 되므로)
    .filter(
      (s) =>
        opts.minObservationDays <= 0 ||
        today.getTime() - new Date(s.createdAt).getTime() >= opts.minObservationDays * DAY,
    )
    .map((s) => {
      const uses = usageCount(logs, s.id, 90, today);
      const reasons: string[] = [];
      if (uses <= opts.maxUses) reasons.push(`최근 90일 이용 ${uses}회`);
      const notes = logs
        .filter((l) => l.subscriptionId === s.id && l.note)
        .map((l) => l.note!);
      if (notes.some((n) => NEGATIVE_KEYWORDS.some((k) => n.includes(k)))) {
        reasons.push('메모에 부정적인 표현이 있어요');
      }
      const monthlyUses = uses / 3;
      return {
        subscriptionId: s.id,
        usesIn90Days: uses,
        costPerUse: monthlyUses > 0 ? Math.round(monthlyAmount(s) / monthlyUses) : null,
        reasons,
      };
    })
    .filter((w) => w.usesIn90Days <= opts.maxUses);
}

/** 캘린더용: 해당 월(month0: 0~11)에 결제되는 구독을 날짜별로 묶는다 */
export function billingsInMonth(
  subs: Subscription[],
  year: number,
  month0: number,
): Map<number, Subscription[]> {
  const map = new Map<number, Subscription[]>();
  for (const s of subs) {
    if (s.decision === 'cancel') continue;
    if (s.cycle === 'yearly' && (s.billingMonth ?? 1) - 1 !== month0) continue;
    const day = clampDay(year, month0, s.billingDay).getDate();
    map.set(day, [...(map.get(day) ?? []), s]);
  }
  return map;
}

/**
 * 앱 내 알림 목록 생성 (설정 토글 반영).
 * 실제 푸시는 expo-notifications로 같은 규칙을 스케줄링하면 된다.
 */
export function buildNotifications(
  subs: Subscription[],
  logs: UsageLog[],
  settings: Settings,
  today = new Date(),
  opts = { billingWithinDays: 3, cancelDaysBefore: 5 },
): AppNotification[] {
  const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const out: AppNotification[] = [];

  if (settings.notifications) {
    for (const s of subs) {
      if (s.decision === 'cancel') continue;
      const w = cancelWindow(s, t, opts.cancelDaysBefore);
      const dDay = Math.round((w.due.getTime() - t.getTime()) / DAY);
      if (dDay <= opts.billingWithinDays) {
        out.push({
          id: `billing-${s.id}`,
          kind: 'billing',
          subscriptionId: s.id,
          title: dDay === 0 ? `오늘 ${s.name} 결제일이에요` : `${s.name} 결제 D-${dDay}`,
          body:
            splitCountOf(s) > 1
              ? `${formatWon(s.amount)}이 결제될 예정이에요. (${splitCountOf(s)}명 · 내 몫 ${formatWon(myAmount(s))})`
              : `${formatWon(s.amount)}이 결제될 예정이에요.`,
          date: t.toISOString(),
        });
      } else if (t >= w.start && t <= w.end) {
        out.push({
          id: `cancel-${s.id}`,
          kind: 'cancelWindow',
          subscriptionId: s.id,
          title: `${s.name} 해지 권장 기간이에요`,
          body: `${w.due.getMonth() + 1}/${w.due.getDate()} 결제 전에 해지 여부를 정해보세요.`,
          date: t.toISOString(),
        });
      }
    }
  }

  if (settings.recommendations) {
    for (const warn of detectLowUsage(subs, logs, t)) {
      const s = subs.find((x) => x.id === warn.subscriptionId)!;
      out.push({
        id: `low-${s.id}`,
        kind: 'lowUsage',
        subscriptionId: s.id,
        title: `${s.name} ${LOW_USAGE_MESSAGE}`,
        body:
          warn.reasons.join(' · ') +
          (warn.costPerUse !== null ? ` · 이용 단가 ${formatWon(warn.costPerUse)}/회` : ''),
        date: t.toISOString(),
      });
    }
  }
  return out;
}

export const formatWon = (n: number) => `${n.toLocaleString('ko-KR')}원`;
