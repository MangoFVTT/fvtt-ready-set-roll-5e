import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const settings = Object.create(null);
const foreignSettings = {
    "dnd5e.attackRollVisibility": "all"
};
const hookHandlers = new Map();

class TestRoll {
    constructor() {
        this.options = {};
    }

    toJSON() {
        return { class: this.constructor.name, options: this.options };
    }
}

class D20Roll extends TestRoll {}
class DamageRoll extends TestRoll {}
class BasicRoll extends TestRoll {}

globalThis.Roll = TestRoll;
globalThis.ChatMessage = class ChatMessage {};
globalThis.HTMLElement = class HTMLElement {};
globalThis.CONFIG = {
    Dice: { D20Roll, DamageRoll, BasicRoll },
    DND5E: { damageTypes: {}, healingTypes: {}, aggregateDamageDisplay: true },
    sounds: { dice: "dice.wav" }
};
globalThis.CONST = {};
globalThis.foundry = {
    applications: {
        api: {
            DialogV2: {},
            ApplicationV2: class ApplicationV2 {}
        },
        handlebars: { renderTemplate: async () => "" }
    },
    audio: { AudioHelper: { play: async () => {} } },
    dice: { terms: { Die: class Die {} } },
    helpers: {
        interaction: {
            KeyboardManager: {
                MODIFIER_KEYS: { CONTROL: "Control", SHIFT: "Shift", ALT: "Alt" },
                MODIFIER_CODES: {
                    Control: ["ControlLeft", "ControlRight", "MetaLeft", "MetaRight"],
                    Shift: ["ShiftLeft", "ShiftRight"],
                    Alt: ["AltLeft", "AltRight"]
                }
            }
        }
    },
    utils: {
        duplicate: value => structuredClone(value),
        getProperty: (object, path) => path.split(".").reduce((value, key) => value?.[key], object),
        isNewerVersion: () => false,
        mergeObject: (target, source) => ({ ...target, ...source })
    }
};
globalThis.Hooks = {
    on: (name, handler) => hookHandlers.set(name, handler),
    once: (name, handler) => hookHandlers.set(name, handler),
    callAll: () => {}
};
globalThis.game = {
    user: { id: "user-1", isGM: false, targets: new Set() },
    keyboard: { downKeys: new Set() },
    keybindings: {
        get: (_namespace, action) => action === "skipDialogNormal"
            ? [{ key: "Shift", modifiers: [] }]
            : []
    },
    settings: {
        get: (namespace, key) => namespace === "ready-set-roll-5e"
            ? settings[key]
            : foreignSettings[`${namespace}.${key}`]
    },
    modules: { get: () => ({ active: false }) },
    messages: new Map(),
    actors: new Map(),
    scenes: new Map(),
    dice3d: null
};
globalThis.canvas = { tokens: { controlled: [] } };
globalThis.ui = { chat: { scrollBottom: () => {} } };
globalThis.fromUuidSync = () => null;
globalThis.$ = () => new EmptyCollection();

const { MODULE_SHORT } = await import("../src/module/const.js");
const { SETTING_NAMES } = await import("../src/utils/settings.js");
const { RollUtility } = await import("../src/utils/roll.js");
const { ActivityUtility } = await import("../src/utils/activity.js");
const { ChatUtility } = await import("../src/utils/chat.js");
const { HOOKS_DND5E, HooksUtility } = await import("../src/utils/hooks.js");

beforeEach(() => {
    hookHandlers.clear();
    game.keyboard.downKeys.clear();
    Object.assign(settings, {
        [SETTING_NAMES.QUICK_VANILLA_ENABLED]: false,
        [SETTING_NAMES.QUICK_ACTIVITY_ENABLED]: true,
        [SETTING_NAMES.QUICK_ABILITY_ENABLED]: true,
        [SETTING_NAMES.QUICK_SKILL_ENABLED]: true,
        [SETTING_NAMES.QUICK_TOOL_ENABLED]: true,
        [SETTING_NAMES.MANUAL_DAMAGE_MODE]: 0,
        [SETTING_NAMES.DAMAGE_BUTTONS_ENABLED]: true,
        [SETTING_NAMES.ALWAYS_SHOW_BUTTONS]: true,
        [SETTING_NAMES.ALWAYS_ROLL_MULTIROLL]: false,
        [SETTING_NAMES.OVERLAY_BUTTONS_ENABLED]: false
    });
    globalThis.$ = () => new EmptyCollection();
    ChatUtility._processingMessages.clear();
});

test("processActivity keeps dnd5e dialogs only for workflows that require input", () => {
    const cases = [
        [{ item: { type: "spell", system: { level: 1 } } }, {}, "leveled spell"],
        [{ type: "order" }, {}, "bastion order"],
        [{ consumption: { targets: [{ type: "spellSlots" }] } }, {}, "spell-slot consumer"],
        [{ consumption: { scaling: { allowed: true } } }, {}, "scalable consumption"],
        [{}, { scaling: 1 }, "pre-seeded upcast"]
    ];

    for (const [activity, usage, label] of cases) {
        const inputs = activityInputs(activity, usage);
        RollUtility.processActivity(activity, inputs.usageConfig, inputs.dialogConfig, inputs.messageConfig);
        assert.equal(inputs.dialogConfig.configure, true, label);
        assert.equal(inputs.messageConfig.data.flags[MODULE_SHORT].quickRoll, true, label);
        assert.equal(inputs.usageConfig.subsequentActions, false, label);
    }

    const cantrip = { item: { type: "spell", system: { level: 0 } } };
    const inputs = activityInputs(cantrip);
    RollUtility.processActivity(cantrip, inputs.usageConfig, inputs.dialogConfig, inputs.messageConfig);
    assert.equal(inputs.dialogConfig.configure, false);
    assert.equal(inputs.usageConfig.subsequentActions, false);
});

test("shift-click preserves the full dnd5e activity flow", () => {
    const activity = {};
    const inputs = activityInputs(activity, { event: { shiftKey: true, clientY: 200 } });

    RollUtility.processActivity(activity, inputs.usageConfig, inputs.dialogConfig, inputs.messageConfig);

    assert.equal(inputs.dialogConfig.configure, true);
    assert.equal(inputs.messageConfig.data.flags[MODULE_SHORT].quickRoll, false);
    assert.equal(inputs.messageConfig.data.flags[MODULE_SHORT].processed, true);
    assert.equal(inputs.usageConfig.event, null);
    assert.equal(inputs.usageConfig.subsequentActions, undefined);
});

test("processRoll overrides dnd5e's dialog default in both directions", () => {
    const slowMessage = { data: { flags: {} } };
    const slowDialog = { configure: false };
    RollUtility.processRoll({ event: { shiftKey: true } }, slowDialog, slowMessage);
    assert.equal(slowDialog.configure, true);
    assert.equal(slowMessage.data.flags[MODULE_SHORT].quickRoll, false);

    const quickMessage = { data: { flags: {} } };
    const quickDialog = { configure: true };
    RollUtility.processRoll({ event: {} }, quickDialog, quickMessage);
    assert.equal(quickDialog.configure, false);
    assert.equal(quickMessage.data.flags[MODULE_SHORT].quickRoll, true);
});

test("canonical roll hooks respect ability, skill, and tool settings independently", () => {
    HooksUtility.registerRollHooks();

    assert.ok(hookHandlers.has("dnd5e.preRollAbilityCheck"));
    assert.ok(hookHandlers.has("dnd5e.preRollSkill"));
    assert.ok(hookHandlers.has("dnd5e.preRollTool"));
    assert.equal(hookHandlers.has("dnd5e.preRollAbilityCheckV2"), false);

    settings[SETTING_NAMES.QUICK_SKILL_ENABLED] = false;
    const chainedMessage = { data: { flags: {} } };
    hookHandlers.get(HOOKS_DND5E.PRE_ROLL_ABILITY_CHECK)(
        { event: {}, hookNames: ["skill", "abilityCheck", "d20Test"] },
        {},
        chainedMessage
    );
    assert.equal(chainedMessage.data.flags[MODULE_SHORT], undefined);

    hookHandlers.get(HOOKS_DND5E.PRE_ROLL_SKILL)({ event: {} }, {}, chainedMessage);
    assert.equal(chainedMessage.data.flags[MODULE_SHORT], undefined);

    settings[SETTING_NAMES.QUICK_SKILL_ENABLED] = true;
    hookHandlers.get(HOOKS_DND5E.PRE_ROLL_SKILL)({ event: {} }, {}, chainedMessage);
    assert.equal(chainedMessage.data.flags[MODULE_SHORT].quickRoll, true);
});

test("preUseActivity delegates the full dnd5e activity context to processActivity", () => {
    HooksUtility.registerRollHooks();
    const activity = { type: "order" };
    const inputs = activityInputs(activity);

    hookHandlers.get(HOOKS_DND5E.PRE_USE_ACTIVITY)(
        activity,
        inputs.usageConfig,
        inputs.dialogConfig,
        inputs.messageConfig
    );

    assert.equal(inputs.dialogConfig.configure, true);
    assert.equal(inputs.usageConfig.subsequentActions, false);
    assert.equal(inputs.messageConfig.data.flags[MODULE_SHORT].quickRoll, true);
});

test("activity consumption persists ammunition in message data and restores only weapon ammo", () => {
    HooksUtility.registerRollHooks();
    const consume = hookHandlers.get(HOOKS_DND5E.ACTIVITY_CONSUMPTION);

    const ammunition = { toObject: () => ({ _id: "arrow", name: "Arrow", type: "consumable" }) };
    const weaponActivity = {
        type: "attack",
        actor: { items: new Map([["arrow", ammunition]]) },
        item: { system: { ammunitionOptions: [{ value: "arrow" }] } }
    };
    const messageConfig = { data: { flags: { [MODULE_SHORT]: { quickRoll: true } } } };
    const arrow = { _id: "arrow", "system.quantity": 9 };
    consume(weaponActivity, {}, messageConfig, { item: [arrow] });

    assert.equal(messageConfig.data.flags[MODULE_SHORT].ammunition, "arrow");
    assert.deepEqual(messageConfig.data.flags[MODULE_SHORT].ammunitionData, {
        _id: "arrow",
        name: "Arrow",
        type: "consumable"
    });
    assert.equal(arrow["system.quantity"], 10);
    assert.equal(messageConfig.flags, undefined);

    const material = { _id: "cannonball", "system.quantity": 9 };
    const materialConfig = { data: { flags: { [MODULE_SHORT]: { quickRoll: true } } } };
    consume(weaponActivity, {}, materialConfig, { item: [material] });
    assert.equal(material["system.quantity"], 9);
    assert.equal(materialConfig.data.flags[MODULE_SHORT].ammunition, undefined);

    const multiConfig = { data: { flags: { [MODULE_SHORT]: { quickRoll: true } } } };
    const multiMaterial = { _id: "cannonball", "system.quantity": 8 };
    const multiArrow = { _id: "arrow", "system.quantity": 9 };
    consume(weaponActivity, {}, multiConfig, { item: [multiMaterial, multiArrow] });
    assert.equal(multiMaterial["system.quantity"], 8);
    assert.equal(multiArrow["system.quantity"], 10);
    assert.equal(multiConfig.data.flags[MODULE_SHORT].ammunition, "arrow");

    const lateConsume = { _id: "arrow", "system.quantity": 9 };
    consume(weaponActivity, {}, { data: { flags: {} } }, { item: [lateConsume] });
    assert.equal(lateConsume["system.quantity"], 9);
});

test("only creation-time usage messages enter the quick-roll pipeline", async () => {
    HooksUtility.registerChatHooks();
    const preCreate = hookHandlers.get("preCreateChatMessage");
    const originalResolver = ActivityUtility._getActivityFromMessage;

    try {
        ActivityUtility._getActivityFromMessage = () => ({ type: "attack" });
        let sourceUpdate;
        const newMessage = {
            type: "usage",
            flags: { dnd5e: { activity: { type: "attack" } } },
            updateSource: update => { sourceUpdate = update; }
        };

        preCreate(newMessage, {}, {}, game.user.id);
        assert.equal(sourceUpdate[`flags.${MODULE_SHORT}`].quickRoll, true);
        assert.equal(sourceUpdate[`flags.${MODULE_SHORT}`].renderAttack, true);

        ActivityUtility._getActivityFromMessage = () => {
            throw new Error("historical messages must not resolve or roll activities");
        };
        const historical = { type: "usage", flags: {}, isAuthor: true };
        await ChatUtility.processChatMessage(historical, {});
        assert.equal(historical.flags[MODULE_SHORT], undefined);
    } finally {
        ActivityUtility._getActivityFromMessage = originalResolver;
    }
});

test("duplicate activity render hooks only run activity actions once", async () => {
    const originalRunActivityActions = ActivityUtility.runActivityActions;
    let calls = 0;
    let release;
    const gate = new Promise(resolve => { release = resolve; });

    try {
        ActivityUtility.runActivityActions = async () => {
            calls++;
            await gate;
        };

        const message = {
            id: "usage-message-1",
            type: "usage",
            isAuthor: true,
            flags: { [MODULE_SHORT]: { quickRoll: true, processed: false } }
        };

        const firstRender = ChatUtility.processChatMessage(message, {});
        await ChatUtility.processChatMessage({ ...message }, {});

        assert.equal(calls, 1);
        release();
        await firstRender;
    } finally {
        release?.();
        ActivityUtility.runActivityActions = originalRunActivityActions;
        ChatUtility._processingMessages.clear();
    }
});

test("save activities with no resolved damage parts do not call rollDamage", () => {
    const originalActivityResolver = ActivityUtility._getActivityFromMessage;
    const originalActorResolver = ActivityUtility._getActorFromMessage;
    let rollDamageCalls = 0;
    let receivedConfig;

    const activity = {
        item: { flags: { dnd5e: {} } },
        getDamageConfig: config => {
            receivedConfig = config;
            return { rolls: [] };
        },
        rollDamage: () => { rollDamageCalls++; }
    };

    try {
        ActivityUtility._getActivityFromMessage = () => activity;
        ActivityUtility._getActorFromMessage = () => ({ items: new Map() });
        const result = ActivityUtility.getDamageFromMessage({
            system: { scaling: 0 },
            flags: { [MODULE_SHORT]: { isCritical: false } }
        });

        assert.equal(result, null);
        assert.equal(rollDamageCalls, 0);
        assert.equal(receivedConfig.scaling, 0);
    } finally {
        ActivityUtility._getActivityFromMessage = originalActivityResolver;
        ActivityUtility._getActorFromMessage = originalActorResolver;
    }
});

test("damage preflight keeps attacks whose damage comes from ammunition", () => {
    const originalActivityResolver = ActivityUtility._getActivityFromMessage;
    const originalActorResolver = ActivityUtility._getActorFromMessage;
    const ammunition = { id: "arrow", system: {} };
    const expected = { rolled: true };
    let receivedConfig;

    const activity = {
        item: { flags: { dnd5e: {} } },
        getDamageConfig: config => {
            receivedConfig = config;
            return { rolls: config.ammunition ? [{}] : [] };
        },
        rollDamage: config => {
            assert.equal(config, receivedConfig);
            return expected;
        }
    };

    try {
        ActivityUtility._getActivityFromMessage = () => activity;
        ActivityUtility._getActorFromMessage = () => ({ items: new Map([["arrow", ammunition]]) });
        const result = ActivityUtility.getDamageFromMessage({
            system: { scaling: 0 },
            flags: { [MODULE_SHORT]: { ammunition: "arrow", isCritical: false } }
        });

        assert.equal(receivedConfig.ammunition, ammunition);
        assert.equal(result, expected);
    } finally {
        ActivityUtility._getActivityFromMessage = originalActivityResolver;
        ActivityUtility._getActorFromMessage = originalActorResolver;
    }
});

test("quick attack prefers equipped usable ammunition over dnd5e option order", async () => {
    const originalActivityResolver = ActivityUtility._getActivityFromMessage;
    const originalActorResolver = ActivityUtility._getActorFromMessage;
    const fire = { id: "fire-arrow", system: { quantity: 5, equipped: false } };
    const plusTwo = { id: "plus-two-arrow", system: { quantity: 5, equipped: true } };
    const actor = { items: new Map([[fire.id, fire], [plusTwo.id, plusTwo]]) };
    let attackConfig;
    let damageConfig;

    const activity = {
        id: "attack-1",
        type: "attack",
        actor,
        item: {
            flags: { dnd5e: {} },
            getFlag: () => undefined,
            system: {
                ammunitionOptions: [
                    { value: fire.id, item: fire, disabled: false },
                    { value: plusTwo.id, item: plusTwo, disabled: false }
                ]
            }
        },
        rollAttack: config => {
            attackConfig = config;
            const roll = new D20Roll();
            roll.options.ammunition = config.ammunition;
            return [roll];
        },
        getDamageConfig: config => {
            damageConfig = config;
            return { rolls: config.ammunition ? [{}] : [] };
        },
        rollDamage: () => []
    };

    try {
        ActivityUtility._getActivityFromMessage = () => activity;
        ActivityUtility._getActorFromMessage = () => actor;
        const message = {
            flags: { [MODULE_SHORT]: { renderAttack: true, renderDamage: true, rolls: [] } },
            system: { scaling: 0 }
        };

        await ActivityUtility.runActivityActions(message);

        assert.equal(attackConfig.ammunition, plusTwo.id);
        assert.equal(message.flags[MODULE_SHORT].ammunition, plusTwo.id);
        assert.equal(damageConfig.ammunition, plusTwo);
    } finally {
        ActivityUtility._getActivityFromMessage = originalActivityResolver;
        ActivityUtility._getActorFromMessage = originalActorResolver;
    }
});

test("quick attack uses no ammunition when all matching ammunition is exhausted", async () => {
    const originalActivityResolver = ActivityUtility._getActivityFromMessage;
    const originalActorResolver = ActivityUtility._getActorFromMessage;
    let attackConfig;

    const activity = {
        id: "attack-1",
        type: "attack",
        item: {
            flags: { dnd5e: {} },
            getFlag: () => undefined,
            system: {
                ammunitionOptions: [
                    { value: "fire-arrow", item: { system: { quantity: 0 } }, disabled: true },
                    { value: "plus-two-arrow", item: { system: { quantity: 0 } }, disabled: true }
                ]
            }
        },
        rollAttack: config => {
            attackConfig = config;
            const roll = new D20Roll();
            roll.options.ammunition = config.ammunition;
            return [roll];
        }
    };

    try {
        ActivityUtility._getActivityFromMessage = () => activity;
        ActivityUtility._getActorFromMessage = () => ({ items: new Map() });
        const message = {
            flags: { [MODULE_SHORT]: { ammunition: undefined, renderAttack: true, rolls: [] } }
        };
        delete message.flags[MODULE_SHORT].ammunition;

        await ActivityUtility.runActivityActions(message);

        assert.equal(attackConfig.ammunition, "");
        assert.equal(message.flags[MODULE_SHORT].ammunition, undefined);
    } finally {
        ActivityUtility._getActivityFromMessage = originalActivityResolver;
        ActivityUtility._getActorFromMessage = originalActorResolver;
    }
});

test("missing ammunition ids are not passed back into dnd5e roll calls", () => {
    const originalActivityResolver = ActivityUtility._getActivityFromMessage;
    const originalActorResolver = ActivityUtility._getActorFromMessage;
    const originalItem = globalThis.Item;
    let attackConfig;
    let damageConfig;
    let reconstructed;

    const activity = {
        item: { flags: { dnd5e: {} } },
        rollAttack: config => {
            attackConfig = config;
            return [];
        },
        getDamageConfig: config => {
            damageConfig = config;
            return { rolls: [] };
        },
        rollDamage: () => []
    };

    try {
        ActivityUtility._getActivityFromMessage = () => activity;
        ActivityUtility._getActorFromMessage = () => ({ items: new Map() });
        globalThis.Item = {
            implementation: class {
                constructor(data, options) {
                    reconstructed = { data, options };
                    this.system = data.system;
                }
            }
        };
        const message = {
            flags: {
                [MODULE_SHORT]: {
                    ammunition: "missing-item",
                    ammunitionData: { _id: "missing-item", system: { damage: "snapshot" } },
                    isCritical: false
                }
            },
            system: { scaling: 0 }
        };

        ActivityUtility.getAttackFromMessage(message);
        ActivityUtility.getDamageFromMessage(message);

        assert.equal(attackConfig.ammunition, "");
        assert.equal(damageConfig.ammunition.system.damage, "snapshot");
        assert.equal(reconstructed.data._id, "missing-item");
    } finally {
        ActivityUtility._getActivityFromMessage = originalActivityResolver;
        ActivityUtility._getActorFromMessage = originalActorResolver;
        globalThis.Item = originalItem;
    }
});

test("runActivityActions retries activity resolution only for an already claimed message", async () => {
    const originalResolver = ActivityUtility._getActivityFromMessage;
    const originalFormula = ActivityUtility.getFormulaFromMessage;
    const originalUpdate = ChatUtility.updateChatMessage;
    const formulaRoll = new BasicRoll();
    let updated = false;

    try {
        ActivityUtility._getActivityFromMessage = () => ({ type: "utility", roll: { name: "Result" } });
        ActivityUtility.getFormulaFromMessage = () => [formulaRoll];
        ChatUtility.updateChatMessage = async () => { updated = true; };

        const message = {
            flags: { [MODULE_SHORT]: { quickRoll: true, processed: false } }
        };
        await ActivityUtility.runActivityActions(message);

        assert.equal(message.flags[MODULE_SHORT].renderFormula, true);
        assert.equal(message.flags[MODULE_SHORT].processed, true);
        assert.equal(message.flags[MODULE_SHORT].rolls.length, 1);
        assert.equal(updated, true);
    } finally {
        ActivityUtility._getActivityFromMessage = originalResolver;
        ActivityUtility.getFormulaFromMessage = originalFormula;
        ChatUtility.updateChatMessage = originalUpdate;
    }
});

test("RSR damage controls remove the native dnd5e 5.3.1+ damage tray", async () => {
    const { root, wrapper, element, elementCollection } = fakeUsageCard();
    globalThis.$ = value => value === element ? elementCollection : new EmptyCollection();

    const message = {
        type: "usage",
        isAuthor: false,
        isContentVisible: true,
        flags: { [MODULE_SHORT]: { quickRoll: true, processed: true } }
    };
    await ChatUtility.processUsageChatMessage(message, root);
    assert.equal(wrapper.removed, true);

    settings[SETTING_NAMES.DAMAGE_BUTTONS_ENABLED] = false;
    const native = fakeUsageCard();
    globalThis.$ = value => value === native.element ? native.elementCollection : new EmptyCollection();
    await ChatUtility.processUsageChatMessage(message, native.root);
    assert.equal(native.wrapper.removed, false);
});

function activityInputs(activity, overrides = {}) {
    return {
        usageConfig: { event: {}, ...overrides },
        dialogConfig: { configure: true },
        messageConfig: { data: { flags: {} } }
    };
}

class EmptyCollection {
    constructor(length = 0) {
        this.length = length;
    }

    addClass() { return this; }
    append() { return this; }
    click() { return this; }
    closest() { return new EmptyCollection(); }
    each() { return this; }
    find() { return new EmptyCollection(); }
    hasClass() { return false; }
    hover() { return this; }
    is() { return false; }
    not() { return this; }
    parent() { return new EmptyCollection(); }
    prepend() { return this; }
    remove() { return this; }
    removeClass() { return this; }
}

function fakeUsageCard() {
    const element = {};
    const wrapper = new EmptyCollection(1);
    wrapper.removed = false;
    wrapper.remove = () => {
        wrapper.removed = true;
        return wrapper;
    };

    const elementCollection = new EmptyCollection(1);
    elementCollection.parent = () => wrapper;

    const tray = new EmptyCollection(1);
    tray.each = callback => {
        callback(0, element);
        return tray;
    };

    const content = new EmptyCollection(1);
    content.find = selector => selector === "damage-application" ? tray : new EmptyCollection();

    const root = new EmptyCollection(1);
    root.find = selector => selector === ".message-content" ? content : new EmptyCollection();

    return { root, wrapper, element, elementCollection };
}
