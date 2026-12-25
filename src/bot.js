'use strict';
/**
 * Aeza Chess \u2014 private Discord control room.
 * Commands: /create /keys /key /stop /resume /extend /logout /unbind /link /stats /help
 * Only the server owner (OWNER_IDS) can use management commands.
 */
const fs = require('node:fs');
const path = require('node:path');
const {
  Client, GatewayIntentBits, Partials, Events, EmbedBuilder, ActionRowBuilder,
  StringSelectMenuBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle,
  SlashCommandBuilder, REST, Routes, AttachmentBuilder,
} = require('discord.js');
const { DURATIONS, durationLabel } = require('./db');

const COLORS = { red: 0xff2942, dark: 0x14080c, green: 0x2ecc71, amber: 0xffb347, grey: 0x4b4b58 };
const fmt = (t) => `<t:${Math.floor(t / 1000)}:R>`;
const fmtFull = (t) => `<t:${Math.floor(t / 1000)}:f>`;

function startBot({ db, adminToken, apiBase, ownerIds = [] }) {
  // Guilds alone is enough: slash commands + buttons/selects/modals come through interactions.
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const assets = path.join(__dirname, '..', 'assets');
  const configFile = path.join(db.dataDir, 'bot-config.json');
  let config = {};
  try { config = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { config = {}; }
  const saveConfig = () => { try { fs.writeFileSync(configFile, JSON.stringify(config, null, 2)); } catch { /* ignore */ } };

  const isOwner = (userId) => ownerIds.includes(String(userId));
  const findKey = (input) => {
    const s = String(input || '').trim();
    if (!s) return null;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return db.byId(s);
    const all = db.all();
    const lower = s.toLowerCase();
    return all.find((k) => k.id.toLowerCase() === lower) || all.find((k) => k.id.toLowerCase().startsWith(lower)) || all.find((k) => k.keyMasked.toLowerCase().endsWith(lower.replace(/^aeza-/i, '')));
  };
  const statusLabel = (st) => ({ active: 'Active', unused: 'Unused', expired: 'Expired', revoked: 'Stopped' }[st] || st);
  const statusColor = (st) => ({ active: COLORS.green, unused: COLORS.grey, expired: COLORS.amber, revoked: COLORS.red }[st] || COLORS.dark);
  const remainStr = (ms) => {
    if (ms == null) return 'Starts on first login';
    if (ms <= 0) return 'Expired';
    const d = Math.floor(ms / 86400000), h = Math.floor((ms % 86400000) / 3600000), m = Math.floor((ms % 3600000) / 60000);
    return d > 0 ? `${d}d ${h}h left` : h > 0 ? `${h}h ${m}m left` : `${m}m left`;
  };
  const keyEmbed = (info) => new EmbedBuilder().setColor(statusColor(info.status)).setTitle(`${statusLabel(info.status)}  \u00B7  ${info.masked}`)
    .setDescription(info.label ? `**${info.label}**` : '_No label_')
    .addFields(
      { name: 'Duration', value: info.durationLabel || durationLabel(info.months), inline: true },
      { name: 'Remaining', value: remainStr(info.status === 'unused' ? null : info.remainingMs), inline: true },
      { name: 'Online', value: info.online ? '\uD83D\uDFE2 Connected' : '\u26AB Offline', inline: true },
      { name: 'Activated', value: info.activatedAt ? fmt(info.activatedAt) : 'Not yet', inline: true },
      { name: 'Expires', value: info.expiresAt ? fmtFull(info.expiresAt) : 'On activation', inline: true },
      { name: 'Locked PC', value: info.deviceName ? `${info.deviceName}\n\`${info.deviceId}\`` : 'Any PC (first login)', inline: true },
    ).setFooter({ text: `ID ${info.id.slice(0, 8)} \u00B7 Aeza Chess licensing` }).setTimestamp();

  const controlRows = (info) => {
    const id = info.id;
    const row1 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`k:stop:${id}`).setLabel('Stop key').setStyle(ButtonStyle.Danger).setDisabled(info.status === 'revoked'),
      new ButtonBuilder().setCustomId(`k:resume:${id}`).setLabel('Resume').setStyle(ButtonStyle.Success).setDisabled(info.status !== 'revoked'),
      new ButtonBuilder().setCustomId(`k:logout:${id}`).setLabel('Force logout').setStyle(ButtonStyle.Secondary).setDisabled(info.sessions === 0),
      new ButtonBuilder().setCustomId(`k:unbind:${id}`).setLabel('Reset PC').setStyle(ButtonStyle.Secondary).setDisabled(!info.hasDevice),
    );
    const row2 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`k:extendmenu:${id}`).setLabel('\uFF0B Extend').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`k:note:${id}`).setLabel('\u270E Edit label').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`k:refresh:${id}`).setLabel('\u27F3 Refresh').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`k:delete:${id}`).setLabel('\uD83D\uDDD1 Delete').setStyle(ButtonStyle.Secondary),
    );
    return [row1, row2];
  };

  function ownerOnly(interaction) {
    if (isOwner(interaction.user.id)) return true;
    interaction.reply({ content: ownerIds.length ? 'This command is reserved for the Aeza owner.' : 'No owner is configured yet. Set OWNER_IDS in .env.', ephemeral: true });
    return false;
  }

  async function notifyDiscordUsers(info, content) {
    for (const l of db.linksFor().filter((x) => x.keyId === info.id)) {
      try { const u = await client.users.fetch(l.discordId); await u.send({ content: `\u265E **Aeza Chess** \u2014 ${content}\nKey: \`${info.masked}\`` }); } catch { /* DMs closed */ }
    }
  }

  const buildCommands = () => [
      new SlashCommandBuilder().setName('create').setDescription('Generate a new Aeza key (owner only)')
        .addStringOption((o) => o.setName('duration').setDescription('How long the key lasts').setRequired(true)
          .addChoices(...DURATIONS.map((d) => ({ name: d.label, value: d.id })), { name: 'Custom (months)', value: 'custom' }))
        .addStringOption((o) => o.setName('label').setDescription('Who is this for? (optional)'))
        .addIntegerOption((o) => o.setName('months').setDescription('Custom duration only: 1\u201348 months').setMinValue(1).setMaxValue(48)),
      new SlashCommandBuilder().setName('keys').setDescription('List Aeza keys with live status (owner only)')
        .addStringOption((o) => o.setName('filter').setDescription('Filter').addChoices({ name: 'All', value: 'all' }, { name: 'Active', value: 'active' }, { name: 'Unused', value: 'unused' }, { name: 'Expired', value: 'expired' }, { name: 'Stopped', value: 'revoked' })),
      new SlashCommandBuilder().setName('key').setDescription('Show one key and its controls (owner only)').addStringOption((o) => o.setName('id').setDescription('Key ID or masked key').setRequired(true).setAutocomplete(true)),
      new SlashCommandBuilder().setName('stop').setDescription('Stop a key and log the user out immediately (owner only)').addStringOption((o) => o.setName('id').setDescription('Key ID or masked key').setRequired(true).setAutocomplete(true)),
      new SlashCommandBuilder().setName('resume').setDescription('Re-enable a stopped key (owner only)').addStringOption((o) => o.setName('id').setDescription('Key ID or masked key').setRequired(true).setAutocomplete(true)),
      new SlashCommandBuilder().setName('extend').setDescription('Add time to a key (owner only)').addStringOption((o) => o.setName('id').setDescription('Key ID or masked key').setRequired(true).setAutocomplete(true))
        .addStringOption((o) => o.setName('duration').setDescription('Time to add').setRequired(true).addChoices(...DURATIONS.map((d) => ({ name: d.label, value: d.id })), { name: 'Remove 1 month', value: 'minus1' }, { name: 'Remove 1 year', value: 'minus12' })),
      new SlashCommandBuilder().setName('logout').setDescription('Log out active sessions but keep the key valid (owner only)').addStringOption((o) => o.setName('id').setDescription('Key ID or masked key').setRequired(true).setAutocomplete(true)),
      new SlashCommandBuilder().setName('unbind').setDescription('Reset which PC a key is locked to (owner only)').addStringOption((o) => o.setName('id').setDescription('Key ID or masked key').setRequired(true).setAutocomplete(true)),
      new SlashCommandBuilder().setName('stats').setDescription('Aeza key overview (owner only)'),
      new SlashCommandBuilder().setName('link').setDescription('Link your key to Discord for expiry DMs')
        .addStringOption((o) => o.setName('key').setDescription('Your full AEZA-... key').setRequired(true)),
      new SlashCommandBuilder().setName('help').setDescription('How to activate Aeza Chess'),
    ].map((c) => c.toJSON());

  client.once(Events.ClientReady, async () => {
    console.log(`[bot] Logged in as ${client.user.tag}`);
    try {
      const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
      const body = buildCommands();
      if (config.guildId) await rest.put(Routes.applicationGuildCommands(client.user.id, config.guildId), { body });
      await rest.put(Routes.applicationCommands(client.user.id), { body });
      console.log('[bot] Slash commands registered' + (config.guildId ? ` (guild ${config.guildId} + global)` : ''));
    } catch (e) { console.error('[bot] command registration failed:', e.message); }
    // Presence: just online, no "Watching / Playing" activity text.
    const tick = () => { try { client.user.setPresence({ status: 'online', activities: [] }); } catch { /* ignore */ } };
    tick();
    setInterval(() => { try { db.prune(); } catch { /* ignore */ } }, 3600000);
    setInterval(() => { sendExpiryReminders().catch(() => {}); }, 30000);
    // One-time cleanup: remove the old control-panel message if a previous version posted one.
    if (config.panelMessageId && !config.panelMsgDeleted) {
      try {
        const ch = await client.channels.fetch(config.panelChannelId).catch(() => null);
        if (ch && ch.isTextBased && ch.isTextBased()) { const old = await ch.messages.fetch(config.panelMessageId).catch(() => null); if (old && old.author && old.author.id === client.user.id) await old.delete().catch(() => {}); }
      } catch { /* ignore */ }
      config.panelMsgDeleted = true; saveConfig();
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isAutocomplete()) return await handleAutocomplete(interaction);
      if (interaction.isChatInputCommand()) return await handleCommand(interaction);
      if (interaction.isButton()) return await handleButton(interaction);
      if (interaction.isStringSelectMenu()) return await handleSelect(interaction);
      if (interaction.isModalSubmit()) return await handleModal(interaction);
    } catch (e) {
      console.error('[bot] interaction error', e);
      try { if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) await interaction.reply({ content: 'Something went wrong: ' + e.message, ephemeral: true }); } catch { /* ignore */ }
    }
  });

  async function handleAutocomplete(interaction) {
    const q = interaction.options.getFocused().toLowerCase();
    const items = db.all().slice().reverse().filter((k) => !q || k.id.startsWith(q) || k.keyMasked.toLowerCase().includes(q) || (k.label || '').toLowerCase().includes(q)).slice(0, 25);
    await interaction.respond(items.map((k) => ({ name: `${k.keyMasked} \u00B7 ${db.statusOf(k)}${k.label ? ' \u00B7 ' + k.label : ''} [${k.id.slice(0, 6)}]`.slice(0, 100), value: k.id })));
  }

  async function handleCommand(interaction) {
    const name = interaction.commandName;
    if (name === 'help') {
      const e = new EmbedBuilder().setColor(COLORS.red).setTitle('Aeza Chess \u2014 Quick Start')
        .setDescription('**1.** Download and open **Aeza Chess.exe**\n**2.** Enter your `AEZA-XXXX-\u2026` key and press **Unlock**\n**3.** Aeza opens chess.com automatically \u2014 start a game\n**4.** Choose **Advise** or **Auto-play**, set your Elo, and let the safety coach guide you')
        .addFields({ name: 'Your key', value: 'Keys are private and lock to one PC. Use `/link key:\u2026` to get expiry reminders by DM.' }, { name: 'Safety first', value: 'Human-like timing, equal-move variety, and a natural-loss suggestion when you win too often. Nothing is injected into chess.com.' })
        .setFooter({ text: 'Aeza Chess \u00B7 Play smarter. Stay under the radar.' });
      const banner = path.join(assets, 'banner.webp');
      if (fs.existsSync(banner)) e.setImage('attachment://banner.webp');
      return interaction.reply({ embeds: [e], ephemeral: true, files: fs.existsSync(banner) ? [new AttachmentBuilder(banner)] : [] });
    }
    if (name === 'link') {
      const k = db.find(interaction.options.getString('key'));
      if (!k) return interaction.reply({ content: '\u274C That key was not found. Check for typos or ask the Aeza owner.', ephemeral: true });
      if (k.revokedAt) return interaction.reply({ content: '\u274C That key is currently stopped.', ephemeral: true });
      db.linkDiscord(interaction.user.id, k.id);
      const info = db.infoOf(k);
      return interaction.reply({ content: `\u2705 Linked to **${info.masked}**${info.label ? ' \u00B7 ' + info.label : ''}.\nStatus: **${statusLabel(info.status)}** \u00B7 ${remainStr(info.status === 'unused' ? null : info.remainingMs)}\nI'll DM you before it expires.`, ephemeral: true });
    }
    if (!ownerOnly(interaction)) return;
    if (name === 'create') {
      const dur = interaction.options.getString('duration');
      const months = dur === 'custom' ? interaction.options.getInteger('months') : Number(DURATIONS.find((d) => d.id === dur).months);
      if (!months) return interaction.reply({ content: 'For custom duration, include `months` (1\u201348).', ephemeral: true });
      const { key, record } = db.createKey({ months, label: interaction.options.getString('label') || '', createdBy: interaction.user.username });
      const info = db.infoOf(record);
      const e = new EmbedBuilder().setColor(COLORS.red).setTitle('New Aeza key generated').setDescription(`\`\`\`\n${key}\n\`\`\``)
        .addFields({ name: 'Duration', value: info.durationLabel, inline: true }, { name: 'Status', value: statusLabel(info.status), inline: true }, { name: 'ID', value: `\`${info.id}\``, inline: true })
        .setFooter({ text: `${info.label ? info.label + ' \u00B7 ' : ''}Copy it now \u2014 the full key is only shown here. It locks to the first PC that logs in.` });
      return interaction.reply({ embeds: [e], ephemeral: true });
    }
    if (name === 'keys') {
      const filter = interaction.options.getString('filter') || 'all';
      let list = db.all().slice().reverse();
      if (filter !== 'all') list = list.filter((k) => db.statusOf(k) === filter);
      const s = db.summary();
      if (!list.length) return interaction.reply({ content: 'No keys match that filter. Use `/create` to generate one.', ephemeral: true });
      const lines = list.slice(0, 15).map((k) => { const i = db.infoOf(k); return `\`${i.masked}\` \u2014 ${statusLabel(i.status)} \u00B7 ${i.durationLabel}${i.status === 'active' ? ' \u00B7 ' + remainStr(i.remainingMs) : ''}${i.label ? ' \u00B7 ' + i.label : ''} \`(${i.id.slice(0, 6)})\``; });
      const e = new EmbedBuilder().setColor(COLORS.dark).setTitle(`Aeza keys \u2014 ${filter === 'all' ? 'All' : filter}`)
        .setDescription(lines.join('\n') + (list.length > 15 ? `\n\u2026and ${list.length - 15} more` : ''))
        .setFooter({ text: `${s.total} keys \u00B7 ${s.active} active \u00B7 ${s.online} online \u00B7 ${s.unused} unused \u00B7 ${s.expired} expired \u00B7 ${s.revoked} stopped` });
      return interaction.reply({ embeds: [e], ephemeral: true });
    }
    if (name === 'stats') {
      const s = db.summary();
      const e = new EmbedBuilder().setColor(COLORS.red).setTitle('Aeza Chess \u2014 Licensing overview')
        .addFields({ name: 'Total keys', value: `${s.total}`, inline: true }, { name: 'Active', value: `${s.active}`, inline: true }, { name: 'Online now', value: `${s.online}`, inline: true }, { name: 'Unused', value: `${s.unused}`, inline: true }, { name: 'Expired', value: `${s.expired}`, inline: true }, { name: 'Stopped', value: `${s.revoked}`, inline: true });
      return interaction.reply({ embeds: [e], ephemeral: true });
    }
    const k = ['key', 'stop', 'resume', 'extend', 'logout', 'unbind'].includes(name) ? findKey(interaction.options.getString('id')) : null;
    if (['key', 'stop', 'resume', 'extend', 'logout', 'unbind'].includes(name) && !k) return interaction.reply({ content: 'Key not found. Use the autocomplete list or an ID prefix like `3fa1b2c4`.', ephemeral: true });
    if (name === 'key') { const info = db.infoOf(k); return interaction.reply({ embeds: [keyEmbed(info)], components: controlRows(info), ephemeral: true }); }
    if (name === 'stop' || name === 'resume') {
      const stamp = () => interaction.id.slice(-4); // unique actor label per interaction is not needed; username is enough
      if (name === 'stop') db.revoke(k.id, interaction.user.username);
      else { const r = db.resume(k.id, interaction.user.username); if (r && r.error === 'expired') return interaction.reply({ content: '\u23F0 That key has already expired \u2014 extend it instead.', ephemeral: true }); }
      const info = db.infoOf(k);
      await interaction.reply({ embeds: [keyEmbed(info)], components: controlRows(info), ephemeral: true });
      return notifyDiscordUsers(info, name === 'stop' ? 'Your Aeza key was stopped by an admin. You have been logged out immediately.' : 'Your Aeza key is active again. You can log back in.');
    }
    if (name === 'extend') {
      const d = interaction.options.getString('duration');
      const months = d === 'minus1' ? -1 : d === 'minus12' ? -12 : DURATIONS.find((x) => x.id === d).months;
      const updated = db.extend(k.id, months, interaction.user.username);
      return interaction.reply({ embeds: [keyEmbed(db.infoOf(updated))], components: controlRows(db.infoOf(updated)), content: `${months > 0 ? 'Added' : 'Removed'} **${durationLabel(Math.abs(months))}**.`, ephemeral: true });
    }
    if (name === 'logout' || name === 'unbind') {
      const info = name === 'logout' ? db.infoOf(db.purgeSessions(k.id, interaction.user.username)) : db.infoOf(db.resetDevice(k.id, interaction.user.username));
      await interaction.reply({ embeds: [keyEmbed(info)], components: controlRows(info), content: name === 'logout' ? 'All sessions were logged out. The key stays valid.' : 'PC lock cleared. The next PC to log in becomes the key\'s device.', ephemeral: true });
      if (name === 'logout') return notifyDiscordUsers(info, 'You were logged out of Aeza Chess by an admin. Your key is still valid \u2014 just log back in.');
      return;
    }
  }

  async function handleSelect(interaction) {
    if (!ownerOnly(interaction)) return;
    const [, action, id] = interaction.customId.split(':');
    const value = interaction.values[0];
    if (action === 'extendpick') {
      const months = value === 'minus1' ? -1 : value === 'minus12' ? -12 : DURATIONS.find((x) => x.id === value).months;
      const updated = db.extend(id, months, interaction.user.username);
      if (!updated) return interaction.reply({ content: 'Key not found.', ephemeral: true });
      const info = db.infoOf(updated);
      return interaction.update({ content: `${months > 0 ? 'Added' : 'Removed'} **${durationLabel(Math.abs(months))}**. ${updated.keyMasked}`, embeds: [keyEmbed(info)], components: controlRows(info) });
    }
  }

  async function handleButton(interaction) {
    if (!ownerOnly(interaction)) return;
    const [, action, id] = interaction.customId.split(':');
    const k = db.byId(id);
    if (!k) return interaction.reply({ content: 'Key not found.', ephemeral: true });
    if (action === 'stop') { db.revoke(k.id, interaction.user.username); const info = db.infoOf(k); await interaction.update({ embeds: [keyEmbed(info)], components: controlRows(info) }); return notifyDiscordUsers(info, 'Your Aeza key was stopped by an admin. You have been logged out immediately.'); }
    if (action === 'resume') {
      const r = db.resume(k.id, interaction.user.username);
      if (r && r.error === 'expired') return interaction.reply({ content: '\u23F0 That key has already expired \u2014 extend it instead.', ephemeral: true });
      const info = db.infoOf(k); await interaction.update({ embeds: [keyEmbed(info)], components: controlRows(info) }); return notifyDiscordUsers(info, 'Your Aeza key is active again. Welcome back!');
    }
    if (action === 'logout') { db.purgeSessions(k.id, interaction.user.username); const info = db.infoOf(k); await interaction.update({ embeds: [keyEmbed(info)], components: controlRows(info) }); return notifyDiscordUsers(info, 'You were logged out of Aeza Chess. Your key is still valid \u2014 just log back in.'); }
    if (action === 'unbind') { db.resetDevice(k.id, interaction.user.username); const info = db.infoOf(k); return interaction.update({ embeds: [keyEmbed(info)], components: controlRows(info) }); }
    if (action === 'delete') { db.delete(k.id, interaction.user.username); return interaction.update({ content: `Deleted \`${k.keyMasked}\`. Any active session was ended.`, embeds: [], components: [] }); }
    if (action === 'refresh') { const info = db.infoOf(k); return interaction.update({ embeds: [keyEmbed(info)], components: controlRows(info) }); }
    if (action === 'extendmenu') {
      const menu = new StringSelectMenuBuilder().setCustomId(`extendpick:${k.id}`).setPlaceholder('Choose time to add').addOptions(DURATIONS.map((d) => ({ label: `\uFF0B ${d.label}`, value: d.id })), { label: '\u2212 Remove 1 month', value: 'minus1' });
      const back = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`k:refresh:${k.id}`).setLabel('\u2190 Back').setStyle(ButtonStyle.Secondary));
      return interaction.update({ components: [new ActionRowBuilder().addComponents(menu), back] });
    }
    if (action === 'note') {
      const modal = new ModalBuilder().setCustomId(`note:${k.id}`).setTitle(`Label & note \u00B7 ${k.keyMasked}`);
      modal.addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('label').setLabel('Label (who is this for?)').setStyle(TextInputStyle.Short).setRequired(false).setValue(k.label || '').setMaxLength(80)),
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('note').setLabel('Private note').setStyle(TextInputStyle.Paragraph).setRequired(false).setValue(k.note || '').setMaxLength(200)),
      );
      return interaction.showModal(modal);
    }
  }

  async function handleModal(interaction) {
    if (!ownerOnly(interaction)) return;
    const [, id] = interaction.customId.split(':');
    const k = db.update(id, { label: interaction.fields.getTextInputValue('label') || '', note: interaction.fields.getTextInputValue('note') || '' }, interaction.user.username);
    if (!k) return interaction.reply({ content: 'Key not found.', ephemeral: true });
    const info = db.infoOf(k);
    return interaction.reply({ embeds: [keyEmbed(info)], components: controlRows(info), ephemeral: true });
  }

  async function sendExpiryReminders() {
    const now = Date.now();
    for (const l of db.linksFor()) {
      const k = db.byId(l.keyId); if (!k || !k.expiresAt || k.revokedAt) continue;
      const left = k.expiresAt - now;
      if (left <= 0) continue;
      for (const [label, thresholdMs, windowMs] of [['24h', 86400000, 900000], ['1h', 3600000, 600000], ['10m', 600000, 300000]]) {
        if (left <= thresholdMs && left > thresholdMs - windowMs && !l.notified[label]) {
          l.notified[label] = true; db.save();
          try { const u = await client.users.fetch(l.discordId); await u.send({ content: `\u23F3 **Aeza Chess** \u2014 your key \`${k.keyMasked}\` expires in about **${label}** (${fmtFull(k.expiresAt)}). Contact the owner to extend it.` }); } catch { /* DMs closed */ }
        }
      }
    }
  }

  client.buildCommands = buildCommands;
  client.login(process.env.DISCORD_TOKEN).catch((e) => console.error('[bot] login failed:', e.message));
  return client;
}

module.exports = { startBot };
