import config from '../config.json';

// ---- Signature Verification ----

function hexToBuffer(hex) {
  return Uint8Array.from(hex.match(/.{1,2}/g).map(b => parseInt(b, 16)));
}

async function verifyRequest(request, publicKey) {
  const signature = request.headers.get('x-signature-ed25519');
  const timestamp  = request.headers.get('x-signature-timestamp');
  const body       = await request.text();

  const key = await crypto.subtle.importKey(
    'raw',
    hexToBuffer(publicKey),
    { name: 'Ed25519' },
    false,
    ['verify']
  );

  const valid = await crypto.subtle.verify(
    'Ed25519',
    key,
    hexToBuffer(signature),
    new TextEncoder().encode(timestamp + body)
  );

  return { valid, body };
}

// ---- Fetch + Filter Banners ----

async function fetchBanners(gameKey, upcoming = false) {
  const game = config.games[gameKey];
  const res  = await fetch(game.api);
  const json = await res.json();

  const allItems = json?.data?.list?.flatMap(g => g.list) ?? [];
  const now      = new Date();

  const banners = allItems
    .filter(item => {
      const isBanner = game.keywords.some(k =>
        item.tag_label?.toLowerCase().includes(k) ||
        item.title?.toLowerCase().includes(k)
      );
      if (!isBanner) return false;

      const start = new Date(item.start_time);
      const end   = new Date(item.end_time);

      return upcoming
        ? start > now               // future banners only
        : start <= now && end > now; // active banners only
    })
    .sort((a, b) => new Date(a.start_time) - new Date(b.start_time))
    .slice(0, 3); // max 3

  return banners.map(b => ({
    title:  b.title,
    start:  b.start_time,
    end:    b.end_time,
    image:  b.banner ?? null,
  }));
}

// ---- Build Embeds ----

function buildEmbeds(gameKey, banners, upcoming) {
  const game  = config.games[gameKey];
  const label = upcoming ? 'Upcoming Banners' : 'Active Banners';

  if (!banners.length) {
    return [{
      title:       `${game.name} — ${label}`,
      description: upcoming
        ? 'No upcoming banners found yet.'
        : 'No active banners right now.',
      color: game.color,
    }];
  }

  // One embed per banner so each gets its own image
  return banners.map((b, i) => ({
    title:  i === 0 ? `${game.name} — ${label}` : '\u200b',
    color:  game.color,
    fields: [
      { name: b.title,   value: '\u200b',                 inline: false },
      { name: 'Starts',  value: b.start,                  inline: true  },
      { name: 'Ends',    value: b.end,                    inline: true  },
    ],
    ...(b.image ? { image: { url: b.image } } : {}),
    ...(i === banners.length - 1
      ? { footer: { text: 'Times are UTC+8' } }
      : {}),
  }));
}

// ---- Register Commands ----

async function registerCommands(env) {
  const games = Object.entries(config.games)
    .filter(([, g]) => g.enabled)
    .map(([key, g]) => ({
      name:        key,
      description: `${g.name} commands`,
      options: [
        {
          name:        'banner',
          description: `Current ${g.name} banners`,
          type:        1,
        },
        {
          name:        'next',
          description: `Upcoming ${g.name} banners (next 3)`,
          type:        1,
        },
      ],
    }));

  const res = await fetch(
    `https://discord.com/api/v10/applications/${env.APPLICATION_ID}/commands`,
    {
      method:  'PUT',
      headers: {
        'Authorization': `Bot ${env.BOT_TOKEN}`,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify(games),
    }
  );

  return res.ok;
}

// ---- Main Handler ----

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  // GET ?setup=true → register slash commands
  if (request.method === 'GET' && url.searchParams.get('setup') === 'true') {
    const ok = await registerCommands(env);
    return new Response(
      ok ? '✅ Commands registered!' : '❌ Failed to register commands.',
      { status: ok ? 200 : 500 }
    );
  }

  if (request.method !== 'POST') {
    return new Response('Not found', { status: 404 });
  }

  // Verify Discord signature
  const { valid, body } = await verifyRequest(request, env.PUBLIC_KEY);
  if (!valid) return new Response('Unauthorized', { status: 401 });

  const interaction = JSON.parse(body);

  // Discord ping handshake
  if (interaction.type === 1) {
    return Response.json({ type: 1 });
  }

  // Slash commands
  if (interaction.type === 2) {
    const cmd = interaction.data.name;                   // hsr / genshin / zzz
    const sub = interaction.data.options?.[0]?.name;    // banner / next

    if (!config.games[cmd]?.enabled) {
      return Response.json({
        type: 4,
        data: { flags: 0, content: `${cmd} is currently disabled.` }
      });
    }

    if (sub === 'banner' || sub === 'next') {
      const upcoming = sub === 'next';

      try {
        const banners = await fetchBanners(cmd, upcoming);
        const embeds  = buildEmbeds(cmd, banners, upcoming);

        return Response.json({
          type: 4,
          data: { flags: 0, embeds }
        });
      } catch (e) {
        return Response.json({
          type: 4,
          data: { content: `Failed to fetch ${config.games[cmd].name} banners. Try again later.` }
        });
      }
    }
  }

  return new Response('Unknown', { status: 400 });
}