import { z } from "zod";

const unknownRecord = z.record(z.string(), z.unknown());
export const authSchema = z.object({
  token: z.string().optional(),
}).passthrough();


export const providerSchema = z.object({
  name: z.string().optional(),
  appid: z.number().optional(),
  version: z.number().optional(),
  timestamp: z.number().optional(),
}).passthrough();

export const mapSchema = z.object({
  name: z.string().optional(),
  matchid: z.string().optional(),
  game_time: z.number().optional(),
  clock_time: z.number().optional(),
  daytime: z.boolean().optional(),
  nightstalker_night: z.boolean().optional(),
  radiant_score: z.number().optional(),
  dire_score: z.number().optional(),
  game_state: z.string().optional(),
  paused: z.boolean().optional(),
  win_team: z.string().optional(),
  customgamename: z.string().optional(),
  ward_purchase_cooldown: z.number().optional(),
  radiant_ward_purchase_cooldown: z.number().optional(),
  dire_ward_purchase_cooldown: z.number().optional(),
  roshan_state: z.string().optional(),
  roshan_state_end_seconds: z.number().optional(),
  radiant_win_chance: z.number().optional(),
}).passthrough();

export const playerSchema = z.object({
  steamid: z.string().optional(),
  accountid: z.string().optional(),
  name: z.string().optional(),
  activity: z.string().optional(),
  kills: z.number().optional(),
  deaths: z.number().optional(),
  assists: z.number().optional(),
  last_hits: z.number().optional(),
  denies: z.number().optional(),
  kill_streak: z.number().optional(),
  commands_issued: z.number().optional(),
  kill_list: unknownRecord.optional(),
  team_name: z.string().optional(),
  player_slot: z.number().optional(),
  team_slot: z.number().optional(),
  gold: z.number().optional(),
  gold_reliable: z.number().optional(),
  gold_unreliable: z.number().optional(),
  gold_from_hero_kills: z.number().optional(),
  gold_from_creep_kills: z.number().optional(),
  gold_from_summon_kills: z.number().optional(),
  gold_from_income: z.number().optional(),
  gold_from_shared: z.number().optional(),
  gpm: z.number().optional(),
  xpm: z.number().optional(),
  onstage_seat: z.number().optional(),
  net_worth: z.number().optional(),
  hero_damage: z.number().optional(),
  hero_healing: z.number().optional(),
  tower_damage: z.number().optional(),
  wards_purchased: z.number().optional(),
  wards_placed: z.number().optional(),
  wards_destroyed: z.number().optional(),
  runes_activated: z.number().optional(),
  camps_stacked: z.number().optional(),
  support_gold_spent: z.number().optional(),
  consumable_gold_spent: z.number().optional(),
  item_gold_spent: z.number().optional(),
  gold_lost_to_death: z.number().optional(),
  gold_spent_on_buybacks: z.number().optional(),
}).passthrough();

export const heroSchema = z.object({
  id: z.number().optional(),
  facet: z.number().optional(),
  name: z.string().optional(),
  xpos: z.number().optional(),
  ypos: z.number().optional(),
  level: z.number().optional(),
  xp: z.number().optional(),
  alive: z.boolean().optional(),
  respawn_seconds: z.number().optional(),
  buyback_cost: z.number().optional(),
  buyback_cooldown: z.number().optional(),
  health: z.number().optional(),
  max_health: z.number().optional(),
  health_percent: z.number().optional(),
  mana: z.number().optional(),
  max_mana: z.number().optional(),
  mana_percent: z.number().optional(),
  silenced: z.boolean().optional(),
  stunned: z.boolean().optional(),
  disarmed: z.boolean().optional(),
  magicimmune: z.boolean().optional(),
  hexed: z.boolean().optional(),
  muted: z.boolean().optional(),
  break: z.boolean().optional(),
  aghanims_scepter: z.boolean().optional(),
  aghanims_shard: z.boolean().optional(),
  smoked: z.boolean().optional(),
  has_debuff: z.boolean().optional(),
  selected_unit: z.boolean().optional(),
  permanent_buffs: unknownRecord.optional(),
  talent_1: z.boolean().optional(),
  talent_2: z.boolean().optional(),
  talent_3: z.boolean().optional(),
  talent_4: z.boolean().optional(),
  talent_5: z.boolean().optional(),
  talent_6: z.boolean().optional(),
  talent_7: z.boolean().optional(),
  talent_8: z.boolean().optional(),
  attributes_level: z.number().optional(),
}).passthrough();

export const abilitySchema = z.object({
  name: z.string(),
  level: z.number().optional(),
  can_cast: z.boolean().optional(),
  passive: z.boolean().optional(),
  ability_active: z.boolean().optional(),
  cooldown: z.number().optional(),
  max_cooldown: z.number().optional(),
  ultimate: z.boolean().optional(),
  charges: z.number().optional(),
  max_charges: z.number().optional(),
  charge_cooldown: z.number().optional(),
}).passthrough();

export const itemSchema = z.object({
  name: z.string(),
  purchaser: z.number().optional(),
  item_level: z.number().optional(),
  contains_rune: z.string().optional(),
  can_cast: z.boolean().optional(),
  cooldown: z.number().optional(),
  max_cooldown: z.number().optional(),
  passive: z.boolean().optional(),
  item_charges: z.number().optional(),
  ability_charges: z.number().optional(),
  max_charges: z.number().optional(),
  charge_cooldown: z.number().optional(),
  charges: z.number().optional(),
}).passthrough();

export const minimapObjectSchema = z.object({
  xpos: z.number().optional(),
  ypos: z.number().optional(),
  image: z.string().optional(),
  team: z.number().optional(),
  yaw: z.number().optional(),
  unitname: z.string().optional(),
  visionrange: z.number().optional(),
  name: z.string().optional(),
  remainingtime: z.number().optional(),
  eventduration: z.number().optional(),
}).passthrough();
export const eventSchema = z.object({
  game_time: z.number().optional(),
  event_type: z.string().optional(),
  courier_team: z.number().optional(),
  killer_player_id: z.number().optional(),
  killed_by_team: z.number().optional(),
  player_id: z.number().optional(),
  snatched: z.boolean().optional(),
  sender_player_id: z.number().optional(),
  receiver_player_id: z.number().optional(),
  tip_amount: z.number().optional(),
  team: z.union([z.number(), z.string()]).optional(),
  bounty_value: z.number().optional(),
  team_gold: z.number().optional(),
}).passthrough();

export const draftTeamSchema = z.object({
  home_team: z.boolean().optional(),
}).catchall(z.unknown());

export const draftSchema = z.object({
  activeteam: z.number().optional(),
  pick: z.boolean().optional(),
  activeteam_time_remaining: z.number().optional(),
  radiant_bonus_time: z.number().optional(),
  dire_bonus_time: z.number().optional(),
  team2: draftTeamSchema.optional(),
  team3: draftTeamSchema.optional(),
}).passthrough();

export const roshanSchema = z.object({
  xpos: z.number().optional(),
  ypos: z.number().optional(),
  health: z.number().optional(),
  max_health: z.number().optional(),
  alive: z.boolean().optional(),
  spawn_phase: z.number().optional(),
  phase_time_remaining: z.number().optional(),
  yaw: z.number().optional(),
  items_drop: unknownRecord.optional(),
}).passthrough();

export const courierSchema = z.object({
  health: z.number().optional(),
  max_health: z.number().optional(),
  alive: z.boolean().optional(),
  respawn_time_remaining: z.number().optional(),
  xpos: z.number().optional(),
  ypos: z.number().optional(),
  yaw: z.number().optional(),
  owner: z.number().optional(),
  flying_upgrade: z.boolean().optional(),
  shield: z.boolean().optional(),
  boost: z.boolean().optional(),
}).passthrough();

export const neutralItemSchema = z.object({
  name: z.string().optional(),
  tier: z.number().optional(),
  charges: z.number().optional(),
  state: z.string().optional(),
  player_id: z.number().nullable().optional(),
}).passthrough();


export const gsiPayloadSchema = z.object({
  auth: authSchema.optional(),
  provider: providerSchema.optional(),
  map: mapSchema.optional(),
  player: z.union([playerSchema, unknownRecord]).optional(),
  hero: z.union([heroSchema, unknownRecord]).optional(),
  abilities: unknownRecord.optional(),
  items: unknownRecord.optional(),
  events: z.array(eventSchema).optional(),
  buildings: unknownRecord.optional(),
  league: unknownRecord.optional(),
  draft: draftSchema.optional(),
  wearables: unknownRecord.optional(),
  minimap: z.record(z.string(), minimapObjectSchema).optional(),
  roshan: roshanSchema.or(unknownRecord).optional(),
  couriers: unknownRecord.optional(),
  neutralitems: unknownRecord.optional(),
  previously: unknownRecord.optional(),
  added: unknownRecord.optional(),
}).passthrough();

export type GsiPayload = z.infer<typeof gsiPayloadSchema>;
export type GsiHero = z.infer<typeof heroSchema>;
export type GsiAbility = z.infer<typeof abilitySchema>;
export type GsiItem = z.infer<typeof itemSchema>;
export type GsiMinimapObject = z.infer<typeof minimapObjectSchema>;
export type GsiEvent = z.infer<typeof eventSchema>;
export type GsiDraft = z.infer<typeof draftSchema>;
export type GsiDraftTeam = z.infer<typeof draftTeamSchema>;
export type GsiRoshan = z.infer<typeof roshanSchema>;
export type GsiCourier = z.infer<typeof courierSchema>;
export type GsiNeutralItem = z.infer<typeof neutralItemSchema>;
