// 授权范围：独立成年旅客可收紧自己的授权；绑定旅客（婴儿/陪同）使用有效授权的共同范围。
// 新增授权只追加、不覆盖历史；接受更窄授权本身不得破坏已经生效的组合。
import type { AuthorizationGrant, AuthorizationScope, PlanCandidate, TravelUnit } from '../domain/types.ts';
import { ts } from '../domain/primitives.ts';

export function intersectScopes(scopes: AuthorizationScope[]): AuthorizationScope {
  if (scopes.length === 0) {
    return { destinations: [], latestArrival: '9999-12-31T23:59:59+00:00', baggage: 'delayed', splitAllowed: true };
  }
  const destinations = scopes.reduce< string[]>((acc, s, i) => (i === 0 ? [...s.destinations] : acc.filter((d) => s.destinations.includes(d))), []);
  const latestMs = Math.min(...scopes.map((s) => ts(s.latestArrival)));
  return {
    destinations,
    latestArrival: new Date(latestMs).toISOString(),
    baggage: scopes.some((s) => s.baggage === 'together') ? 'together' : 'delayed',
    splitAllowed: scopes.every((s) => s.splitAllowed),
  };
}

/** 取单元的有效共同授权：每位成年成员取其最新授权；婴儿/被陪同者继承绑定监护人 */
export function effectiveUnitScope(unit: TravelUnit, grants: AuthorizationGrant[], atMs: number): AuthorizationScope | null {
  const latestByPax = new Map<string, AuthorizationGrant>();
  for (const g of grants) {
    if (ts(g.grantedAt) > atMs) continue;
    const cur = latestByPax.get(g.pax);
    if (!cur || ts(g.grantedAt) > ts(cur.grantedAt)) latestByPax.set(g.pax, g);
  }
  const scopes: AuthorizationScope[] = [];
  for (const adult of unit.adults) {
    const g = latestByPax.get(adult);
    if (g) scopes.push(g.scope);
  }
  // 婴儿自身没有授权时，其范围已随绑定成人（单元成人集合包含监护人）
  if (scopes.length === 0) return null;
  return intersectScopes(scopes);
}

/** 校验方案是否落在授权范围内；返回越界原因码（空数组=通过） */
export function checkScopeCovers(scope: AuthorizationScope, plan: PlanCandidate): string[] {
  const violations: string[] = [];
  if (!scope.destinations.includes(plan.destination)) {
    violations.push(`DEST_OUT_OF_SCOPE: ${plan.destination} 不在授权目的地 ${scope.destinations.join('/')}`);
  }
  if (plan.arrivesAt && ts(plan.arrivesAt) > ts(scope.latestArrival)) {
    violations.push(`ARRIVAL_OUT_OF_SCOPE: ${plan.arrivesAt} 晚于授权到达 ${scope.latestArrival}`);
  }
  if (scope.baggage === 'together') {
    // 人包同到授权不禁止选择方案，但行李未确认时不得给出无条件登机承诺（视图层控制）
  }
  if (plan.unitId && !scope.splitAllowed) {
    // 单元本身已由绑定关系确定；splitAllowed 影响分组，不影响已划分单元
  }
  return violations;
}
