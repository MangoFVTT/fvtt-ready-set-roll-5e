import { MODULE_SHORT, MODULE_TITLE } from "../module/const.js";
import { ActivityUtility } from "./activity.js";
import { ChatUtility } from "./chat.js";
import { CoreUtility } from "./core.js";
import { LogUtility } from "./log.js";
import { ROLL_TYPE, RollUtility } from "./roll.js";
import { SETTING_NAMES, SettingsUtility } from "./settings.js";

export const HOOKS_CORE = { INIT: "init", READY: "ready" }

export const HOOKS_DND5E = {
    PRE_ROLL_ABILITY_CHECK: "dnd5e.preRollAbilityCheck",
    PRE_ROLL_SAVING_THROW: "dnd5e.preRollSavingThrow",
    PRE_ROLL_SKILL: "dnd5e.preRollSkill",
    PRE_ROLL_TOOL_CHECK: "dnd5e.preRollTool",
    PRE_ROLL_ATTACK: "dnd5e.preRollAttack",
    PRE_ROLL_DAMAGE: "dnd5e.preRollDamage",
    PRE_USE_ACTIVITY: "dnd5e.preUseActivity",
    // POST_USE_ACTIVITY removed: in dnd5e 5.3.0 we use usageConfig.subsequentActions = false
    // in PRE_USE_ACTIVITY instead of returning false from POST_USE_ACTIVITY to block auto-rolls.
    ACTIVITY_CONSUMPTION: "dnd5e.activityConsumption",
    DISPLAY_CARD: "dnd5e.displayCard",
    RENDER_CHAT_MESSAGE: "dnd5e.renderChatMessage",
    RENDER_ITEM_SHEET: "renderItemSheet5e",
    RENDER_ACTOR_SHEET: "renderActorSheet5e",
}

export const HOOKS_INTEGRATION = { DSN_ROLL_COMPLETE: "diceSoNiceRollComplete" }

export class HooksUtility {
    static registerModuleHooks() {
        Hooks.once(HOOKS_CORE.INIT, () => {
            LogUtility.log(`Initialising ${MODULE_TITLE}`);
            SettingsUtility.registerSettings();
            HooksUtility.registerRollHooks();
            HooksUtility.registerChatHooks();
        });

        Hooks.on(HOOKS_CORE.READY, () => {
            CONFIG[MODULE_SHORT].combinedDamageTypes = foundry.utils.mergeObject(
                Object.fromEntries(Object.entries(CONFIG.DND5E.damageTypes).map(([k, v]) => [k, v.label])),
                Object.fromEntries(Object.entries(CONFIG.DND5E.healingTypes).map(([k, v]) => [k, v.label])),
                { recursive: false }
            );
            CONFIG.DND5E.aggregateDamageDisplay = SettingsUtility.getSettingValue(SETTING_NAMES.AGGREGATE_DAMAGE) ?? true;
            LogUtility.log(`Loaded ${MODULE_TITLE}`);
        });
    }

    static registerRollHooks() {
        LogUtility.log("Registering roll hooks");

        Hooks.on(HOOKS_DND5E.PRE_ROLL_ABILITY_CHECK, (config, dialog, message) => {
            // Skill and tool checks also emit the ability-check hook. Let their own
            // settings control those paths instead of allowing the ability setting to
            // claim them first.
            if (config.hookNames?.some(name => name === "skill" || name === "tool")) return true;

            if (SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_ABILITY_ENABLED)) {
                RollUtility.processRoll(config, dialog, message);
            }
            return true;
        });

        Hooks.on(HOOKS_DND5E.PRE_ROLL_SAVING_THROW, (config, dialog, message) => {
            if (SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_ABILITY_ENABLED)) {
                RollUtility.processRoll(config, dialog, message);
            }
            return true;
        });

        Hooks.on(HOOKS_DND5E.PRE_ROLL_SKILL, (config, dialog, message) => {
            if (SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_SKILL_ENABLED)) {
                RollUtility.processRoll(config, dialog, message);
            }
            return true;
        });

        Hooks.on(HOOKS_DND5E.PRE_ROLL_TOOL_CHECK, (config, dialog, message) => {
            if (SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_TOOL_ENABLED)) {
                RollUtility.processRoll(config, dialog, message);
            }
            return true;
        });

        Hooks.on(HOOKS_DND5E.PRE_USE_ACTIVITY, (activity, usageConfig, dialogConfig, messageConfig) => {
            if (
                SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_ACTIVITY_ENABLED)
                && !SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_VANILLA_ENABLED)
            ) {
                RollUtility.processActivity(activity, usageConfig, dialogConfig, messageConfig);
            }
            return true;
        });

        Hooks.on(HOOKS_DND5E.PRE_ROLL_ATTACK, (config, dialog, message) => {
            if (
                !SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_ACTIVITY_ENABLED)
                || SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_VANILLA_ENABLED)
            ) return true;

            const flags = message?.flags || message?.data?.flags;
            if (!flags || !flags[MODULE_SHORT]?.quickRoll) return true;

            for (const roll of config.rolls) {
                roll.options.advantage ??= config.advantage;
                roll.options.disadvantage ??= config.disadvantage;
            }
            dialog.configure = false;
            return true;
        });

        Hooks.on(HOOKS_DND5E.PRE_ROLL_DAMAGE, (config, dialog, message) => {
            if (
                !SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_ACTIVITY_ENABLED)
                || SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_VANILLA_ENABLED)
            ) return true;

            const flags = message?.flags || message?.data?.flags;
            if (!flags || !flags[MODULE_SHORT]?.quickRoll) return true;

            for (const roll of config.rolls) {
                roll.options ??= {};
                roll.options.isCritical ??= config.isCritical;
            }
            dialog.configure = false;
            return true;
        });

        // dnd5e 5.3 stores usage-message data under messageConfig.data and exposes item
        // consumption updates as updates.item.
        Hooks.on(HOOKS_DND5E.ACTIVITY_CONSUMPTION, (activity, usageConfig, messageConfig, updates) => {
            if (
                !SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_ACTIVITY_ENABLED)
                || SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_VANILLA_ENABLED)
            ) return;

            // A later chat-card "Consume Resource" action reaches this hook with no RSR
            // creation flags and must remain ordinary material consumption.
            const moduleFlags = messageConfig.data?.flags?.[MODULE_SHORT];
            if (!moduleFlags) return;

            const hasAttack = activity.type === "attack" || !!activity.attack || activity.hasOwnProperty(ROLL_TYPE.ATTACK);
            const items = updates.item;
            if (!hasAttack || !items?.length) return;

            // Only weapon ammunition is also decremented by rollAttack. Material/resource
            // targets must retain the full decrement prepared by the consumption phase.
            const ammunitionOptions = activity.item?.system?.ammunitionOptions ?? [];
            const ammo = items.find(item =>
                (item["system.quantity"] !== undefined || item["system.uses.spent"] !== undefined)
                && ammunitionOptions.some(option => option.value === item._id)
            );
            if (!ammo) return;

            moduleFlags.ammunition = ammo._id;
            const ammunition = activity.actor?.items?.get(ammo._id);
            if (ammunition) moduleFlags.ammunitionData = ammunition.toObject();
            if (ammo["system.quantity"] !== undefined) ammo["system.quantity"]++;
        });
    }

    static registerChatHooks() {
        LogUtility.log("Registering chat hooks");

        Hooks.on("preCreateChatMessage", (message, data, options, userId) => {
            if (userId !== game.user.id) return;

            const t = message.type;
            // dnd5e 5.3.0: Usage cards are typed as "usage" (plain string, set in
            // Activity#_createUsageMessage). The "dnd5e.usage" variant and the
            // flags.dnd5e.use / flags.dnd5e.messageType === "usage" checks are kept as
            // fallbacks for messages created by older dnd5e versions that may still exist
            // in a world's chat history or be produced by other modules.
            const isUsage = t === "usage"
                || t === "dnd5e.usage"
                || (!t && (message.flags?.dnd5e?.messageType === "usage" || !!message.flags?.dnd5e?.use));

            if (isUsage && SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_ACTIVITY_ENABLED)) {
                const quickVanilla = SettingsUtility.getSettingValue(SETTING_NAMES.QUICK_VANILLA_ENABLED);
                if (quickVanilla) return;

                const flags = { ...(message.flags?.[MODULE_SHORT] || {}) };
                flags.quickRoll ??= true;
                flags.processed ??= false;

                const activity = ActivityUtility._getActivityFromMessage(message);

                if (activity) {
                    ActivityUtility.setRenderFlags(activity, flags);
                } else if (flags.quickRoll) {
                    LogUtility.logWarning("Could not resolve activity during preCreate; will retry at render.");
                }

                message.updateSource({ [`flags.${MODULE_SHORT}`]: flags });
            }
        });

        Hooks.on("renderChatMessageHTML", (message, html) => {
            ChatUtility.processChatMessage(message, html);
        });

        // dnd5e 5.3.0: For usage (activity) messages, ChatMessage5e.renderHTML() calls
        // system.getHTML() after the renderChatMessageHTML hook, which completely replaces
        // .message-content innerHTML. RSR's injection for activity cards must therefore
        // happen here, after system.getHTML() has finished rewriting the DOM.
        Hooks.on(HOOKS_DND5E.RENDER_CHAT_MESSAGE, (message, html) => {
            ChatUtility.processUsageChatMessage(message, html);
        });
    }

    static registerSheetHooks() {}
    static registerIntegrationHooks() {}
}
