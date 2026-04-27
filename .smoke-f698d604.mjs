
  import('./src/server/services/search-service.ts').then(async ({tavilySearch, isTavilyConfigured, formatTavilyResultForLlm}) => {
    console.log('isConfigured (no env):', isTavilyConfigured());
    const r = await tavilySearch({query: '三亚 4月天气'});
    console.log('result.status:', r.status, 'reason:', r.status==='error'? r.reason:'-');
    console.log('formatted:', formatTavilyResultForLlm(r, {query: '三亚 4月天气'}));
  });
