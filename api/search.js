const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Busca imagens diretamente via endpoint interno do Pinterest usando paginação por bookmarks
 */
async function scrapePinterest(query, targetCount = 65) {
  const results = new Set();

  try {
    // 1. Obtém sessão e CSRF token inicial
    const initRes = await fetch(
      `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(query)}`,
      {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
        },
      }
    );

    const rawCookies = initRes.headers.getSetCookie
      ? initRes.headers.getSetCookie()
      : [initRes.headers.get('set-cookie') || ''];

    const cookieString = rawCookies
      .map((c) => c.split(';')[0])
      .filter(Boolean)
      .join('; ');

    const csrfMatch = cookieString.match(/csrftoken=([^;]+)/);
    const csrfToken = csrfMatch ? csrfMatch[1] : '';

    // Extrai URLs já embutidas no HTML inicial (SSR)
    const initialHtml = await initRes.text();
    const initialMatches = initialHtml.match(/https:\/\/i\.pinimg\.com\/(?:236x|474x|564x|736x|originals)\/[a-zA-Z0-9/_-]+\.(?:jpg|jpeg|png|webp)/g) || [];
    for (const url of initialMatches) {
      if (results.size < targetCount) {
        results.add(url.replace(/\/(236x|474x|564x)\//, '/736x/'));
      }
    }

    // 2. Pagina usando a API interna BaseSearchResource
    let bookmarks = [];
    let attempts = 0;

    while (results.size < targetCount && attempts < 5) {
      attempts++;

      const sourceUrl = `/search/pins/?q=${encodeURIComponent(query)}`;
      const dataPayload = {
        options: {
          query,
          scope: 'pins',
          bookmarks: bookmarks.length ? bookmarks : undefined,
        },
        context: {},
      };

      const apiUrl = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(
        sourceUrl
      )}&data=${encodeURIComponent(JSON.stringify(dataPayload))}`;

      const apiRes = await fetch(apiUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'application/json, text/javascript, */*, q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          'X-APP-VERSION': 'c056fb7',
          'X-Pinterest-AppState': 'active',
          'X-Pinterest-Source-Url': sourceUrl,
          'X-Pinterest-PWS-Handler': 'www/search/[scope].js',
          ...(csrfToken ? { 'X-CSRFToken': csrfToken } : {}),
          ...(cookieString ? { Cookie: cookieString } : {}),
        },
      });

      if (!apiRes.ok) break;

      const json = await apiRes.json();
      const resourceData = json?.resource_response;
      const pins = resourceData?.data?.results || [];

      if (!pins.length) break;

      for (const pin of pins) {
        if (results.size >= targetCount) break;
        // Prioriza a maior resolução disponível no objeto do pin
        const bestUrl =
          pin?.images?.orig?.url ||
          pin?.images?.['736x']?.url ||
          pin?.images?.['564x']?.url;

        if (bestUrl) {
          results.add(bestUrl);
        }
      }

      const nextBookmarks = resourceData?.bookmark ? [resourceData.bookmark] : [];
      if (!nextBookmarks.length || nextBookmarks[0] === '-end-') break;
      bookmarks = nextBookmarks;
    }
  } catch (err) {
    console.error('Erro Pinterest:', err.message);
  }

  return Array.from(results);
}

/**
 * Busca URLs diretas de imagens no Google Imagens (modo web leve sem browser)
 */
async function scrapeGoogleImages(query, targetCount = 60) {
  const results = new Set();

  try {
    const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}&udm=2&hl=pt-BR`;
    const res = await fetch(searchUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
      },
    });

    const html = await res.text();

    // Extrai URLs de imagens de alta resolução embutidas nos blocos JSON do Google Images
    const regex = /\["(https:\/\/[^"]+\.(?:jpg|jpeg|png|webp)(?:\?[^"]*)?)",\d+,\d+\]/gi;
    let match;

    while ((match = regex.exec(html)) !== null && results.size < targetCount) {
      let rawUrl = match[1];

      // Decodifica escapes unicode comuns no payload do Google (\u003d, \u0026, etc.)
      rawUrl = rawUrl
        .replace(/\\u003d/g, '=')
        .replace(/\\u0026/g, '&')
        .replace(/\\\//g, '/');

      // Ignora thumbnails internos do próprio Google
      if (
        !rawUrl.includes('encrypted-tbn0.gstatic.com') &&
        !rawUrl.includes('gstatic.com') &&
        !rawUrl.includes('google.com')
      ) {
        results.add(rawUrl);
      }
    }
  } catch (err) {
    console.error('Erro Google Images:', err.message);
  }

  return Array.from(results);
}

/**
 * Handler principal da Serverless Function (Vercel)
 */
export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const query = (req.query.q || '').trim();
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 150);
  const source = (req.query.source || 'all').toLowerCase(); // 'all' | 'pinterest' | 'google'

  if (!query) {
    return res.status(400).json({
      error: 'O parâmetro "q" é obrigatório. Exemplo: /api/search?q=arquitetura+moderna',
    });
  }

  const startTime = Date.now();

  // Executa ambas as fontes em paralelo para máxima velocidade
  const [pinterestImages, googleImages] = await Promise.all([
    source === 'all' || source === 'pinterest'
      ? scrapePinterest(query, source === 'pinterest' ? limit : Math.ceil(limit * 0.65))
      : Promise.resolve([]),
    source === 'all' || source === 'google'
      ? scrapeGoogleImages(query, source === 'google' ? limit : Math.ceil(limit * 0.65))
      : Promise.resolve([]),
  ]);

  // Intercala e remove duplicatas até atingir o limite exato
  const combined = new Set();
  const maxLen = Math.max(pinterestImages.length, googleImages.length);

  for (let i = 0; i < maxLen && combined.size < limit; i++) {
    if (pinterestImages[i] && combined.size < limit) {
      combined.add(pinterestImages[i]);
    }
    if (googleImages[i] && combined.size < limit) {
      combined.add(googleImages[i]);
    }
  }

  const images = Array.from(combined);

  // Cache na CDN da Vercel por 1 hora para consultas repetidas ficarem instantâneas
  res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');

  return res.status(200).json({
    query,
    total: images.length,
    breakdown: {
      pinterest: pinterestImages.length,
      google: googleImages.length,
    },
    elapsedMs: Date.now() - startTime,
    images,
  });
}