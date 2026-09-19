export type MapLane = "top" | "mid" | "bottom";

export type StrategicRegion =
  | "top_lane"
  | "mid_lane"
  | "bottom_lane"
  | "radiant_triangle"
  | "dire_triangle"
  | "radiant_jungle"
  | "dire_jungle"
  | "river"
  | "roshan_river"
  | "radiant_base"
  | "dire_base"
  | "unknown";

export interface WorldPosition {
  x: number;
  y: number;
}

export interface LaneLocation {
  lane?: MapLane;
  distanceToLane: number;
}

export interface NearbyTower {
  name: string;
  lane?: MapLane;
  distance: number;
  position: WorldPosition;
}

export interface LaneSafetyState {
  lane?: MapLane;
  alliedCreepsNearby: number;
  enemyCreepsNearby: number;
  nearestAlliedCreepDistance?: number;
  nearestEnemyCreepDistance?: number;
  nearestAlliedTower?: NearbyTower;
  nearestEnemyTower?: NearbyTower;
  enemyTeleportThreat: boolean;
  towerDiveRisk: boolean;
  unsupportedPush: boolean;
}

export interface TacticalMinimapObject {
  xpos?: number;
  ypos?: number;
  image?: string;
  team?: number;
  unitname?: string;
}

const maximumLaneDistance = 1_000;

// Standard Dota lane centerlines, calibrated from the current client's T1-T3 tower positions.
// Points run from the Radiant base toward the Dire base.
const lanePaths: Readonly<Record<MapLane, readonly WorldPosition[]>> = {
  top: [
    { x: -6_592, y: -3_408 },
    { x: -6_501, y: -872 },
    { x: -6_336, y: 1_856 },
    { x: -5_274, y: 6_036 },
    { x: -128, y: 6_016 },
    { x: 3_552, y: 5_776 },
  ],
  mid: [
    { x: -4_640, y: -4_144 },
    { x: -3_190, y: -2_926 },
    { x: -1_544, y: -1_408 },
    { x: 524, y: 652 },
    { x: 2_496, y: 2_112 },
    { x: 4_272, y: 3_759 },
  ],
  bottom: [
    { x: -3_952, y: -6_112 },
    { x: -360, y: -6_256 },
    { x: 4_859, y: -6_379 },
    { x: 6_269, y: -2_240 },
    { x: 6_400, y: 384 },
    { x: 6_336, y: 3_032 },
  ],
};

function distanceToSegment(point: WorldPosition, start: WorldPosition, end: WorldPosition): number {
  const deltaX = end.x - start.x;
  const deltaY = end.y - start.y;
  const lengthSquared = deltaX * deltaX + deltaY * deltaY;
  if (lengthSquared === 0) return Math.hypot(point.x - start.x, point.y - start.y);

  const projection = ((point.x - start.x) * deltaX + (point.y - start.y) * deltaY) / lengthSquared;
  const fraction = Math.max(0, Math.min(1, projection));
  return Math.hypot(
    point.x - (start.x + fraction * deltaX),
    point.y - (start.y + fraction * deltaY),
  );
}

function distanceToPath(point: WorldPosition, path: readonly WorldPosition[]): number {
  let nearest = Number.POSITIVE_INFINITY;
  for (let index = 1; index < path.length; index++) {
    nearest = Math.min(nearest, distanceToSegment(point, path[index - 1]!, path[index]!));
  }
  return nearest;
}

export function locateMapLane(position: WorldPosition): LaneLocation {
  let nearestLane: MapLane = "mid";
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const lane of ["top", "mid", "bottom"] as const) {
    const distance = distanceToPath(position, lanePaths[lane]);
    if (distance >= nearestDistance) continue;
    nearestLane = lane;
    nearestDistance = distance;
  }

  return {
    lane: nearestDistance <= maximumLaneDistance ? nearestLane : undefined,
    distanceToLane: nearestDistance,
  };
}

const roshanPits: readonly WorldPosition[] = [
  { x: -2_350, y: 1_850 },
  { x: 2_350, y: -1_850 },
];

export function locateStrategicRegion(position: WorldPosition | undefined): StrategicRegion {
  if (!position) return "unknown";
  const { x, y } = position;
  if (Math.hypot(x + 6_300, y + 6_000) <= 2_200) return "radiant_base";
  if (Math.hypot(x - 6_300, y - 6_000) <= 2_200) return "dire_base";
  if (roshanPits.some((pit) => Math.hypot(x - pit.x, y - pit.y) <= 1_350)) return "roshan_river";
  const lane = locateMapLane(position);
  if (lane.lane && lane.distanceToLane <= 750) return `${lane.lane}_lane`;
  if (Math.abs(x + y) <= 1_050) return "river";
  if (x >= 350 && y <= -350) return "radiant_triangle";
  if (x <= -350 && y >= 350) return "dire_triangle";
  return x + y < 0 ? "radiant_jungle" : "dire_jungle";
}

function roundedDistance(left: WorldPosition, right: WorldPosition): number {
  return Math.round(Math.hypot(left.x - right.x, left.y - right.y));
}

function nearestDistance(
  objects: readonly TacticalMinimapObject[],
  position: WorldPosition,
): number | undefined {
  let nearest = Number.POSITIVE_INFINITY;
  for (const object of objects) {
    if (object.xpos === undefined || object.ypos === undefined) continue;
    nearest = Math.min(nearest, roundedDistance(position, { x: object.xpos, y: object.ypos }));
  }
  return Number.isFinite(nearest) ? nearest : undefined;
}

function nearestTower(
  objects: readonly TacticalMinimapObject[],
  position: WorldPosition,
): NearbyTower | undefined {
  let nearest: NearbyTower | undefined;
  for (const object of objects) {
    if (object.xpos === undefined || object.ypos === undefined) continue;
    const towerPosition = { x: object.xpos, y: object.ypos };
    const distance = roundedDistance(position, towerPosition);
    if (nearest && nearest.distance <= distance) continue;
    nearest = {
      name: object.unitname ?? "tower",
      lane: locateMapLane(towerPosition).lane,
      distance,
      position: towerPosition,
    };
  }
  return nearest;
}

export function summarizeLaneSafety(
  objects: readonly TacticalMinimapObject[],
  position: WorldPosition | undefined,
  team: number | undefined,
): LaneSafetyState {
  if (!position || team === undefined) {
    return {
      alliedCreepsNearby: 0,
      enemyCreepsNearby: 0,
      enemyTeleportThreat: false,
      towerDiveRisk: false,
      unsupportedPush: false,
    };
  }

  const lane = locateMapLane(position).lane;
  const creeps = objects.filter((object) => object.image === "minimap_creep");
  const alliedCreeps = creeps.filter((object) => object.team === team);
  const enemyCreeps = creeps.filter((object) => object.team !== undefined && object.team !== team);
  const towers = objects.filter((object) => object.image?.startsWith("minimap_tower"));
  const nearestAlliedTower = nearestTower(towers.filter((object) => object.team === team), position);
  const nearestEnemyTower = nearestTower(
    towers.filter((object) => object.team !== undefined && object.team !== team),
    position,
  );
  const nearestAlliedCreepDistance = nearestDistance(alliedCreeps, position);
  const nearestEnemyCreepDistance = nearestDistance(enemyCreeps, position);
  const alliedCreepsNearby = alliedCreeps.filter((object) =>
    object.xpos !== undefined
    && object.ypos !== undefined
    && roundedDistance(position, { x: object.xpos, y: object.ypos }) <= 1_800
  ).length;
  const enemyCreepsNearby = enemyCreeps.filter((object) =>
    object.xpos !== undefined
    && object.ypos !== undefined
    && roundedDistance(position, { x: object.xpos, y: object.ypos }) <= 1_800
  ).length;
  const enemyTeleportThreat = (nearestEnemyTower?.distance ?? Number.POSITIVE_INFINITY) <= 3_200;
  const towerDiveRisk = (nearestEnemyTower?.distance ?? Number.POSITIVE_INFINITY) <= 1_600;

  return {
    lane,
    alliedCreepsNearby,
    enemyCreepsNearby,
    nearestAlliedCreepDistance,
    nearestEnemyCreepDistance,
    nearestAlliedTower,
    nearestEnemyTower,
    enemyTeleportThreat,
    towerDiveRisk,
    unsupportedPush: lane !== undefined && alliedCreepsNearby === 0 && enemyTeleportThreat,
  };
}
