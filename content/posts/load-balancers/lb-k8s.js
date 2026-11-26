/* Quadros da parte de Kubernetes e API gateway: as regras que o kube-proxy
   gera, o casamento de rotas da Gateway API e o token bucket. */
(function () {
  'use strict';
  var LB = window.LB, el = LB.el, svg = LB.svg;

  // ------------------------------------------------------------ kube-proxy
  var B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  function base32(bytes) {
    var bits = 0, valor = 0, saida = '';
    for (var i = 0; i < bytes.length; i++) {
      valor = (valor << 8) | bytes[i]; bits += 8;
      while (bits >= 5) { saida += B32[(valor >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) saida += B32[(valor << (5 - bits)) & 31];
    return saida;
  }

  function hash16(texto, n) {
    var dados = new TextEncoder().encode(texto);
    return crypto.subtle.digest('SHA-256', dados).then(function (h) { return base32(new Uint8Array(h)).slice(0, n || 16); });
  }

  // O kube-proxy escreve 1/n com 10 casas; o iptables guarda como inteiro
  // de 31 bits e o iptables-save imprime com 11 casas.
  function probIptables(n) {
    var p = parseFloat((1 / n).toFixed(10));
    var guardado = Math.round(p * 0x80000000);
    return (guardado / 0x80000000).toFixed(11);
  }

  LB.labs.kubeproxy = function (raiz) {
    var st = { modo: 'iptables', ns: 'loja', svc: 'web', porta: 'http', ip: '10.96.120.15', p: 80, alvo: 8080, n: 3 };
    var saida = el('pre', { class: 'lblab-saida' });
    var tabela = el('div', { class: 'lblab-rolagem' });
    var nota = el('p', { class: 'lblab-nota' });

    function pods() {
      var lista = [];
      for (var i = 0; i < st.n; i++) lista.push('10.244.' + (i % 3 + 1) + '.' + (5 + i * 7 % 240) + ':' + st.alvo);
      return lista;
    }

    function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }

    function atualiza() {
      if (!(window.crypto && crypto.subtle)) {
        saida.textContent = 'Este navegador não expõe crypto.subtle nesta página, então não dá para calcular os nomes das chains.';
        return;
      }
      var nome = st.ns + '/' + st.svc + ':' + st.porta;
      var eps = pods();
      if (st.modo === 'iptables') {
        Promise.all([hash16(nome + 'tcp')].concat(eps.map(function (e) { return hash16(nome + 'tcp' + e); }))).then(function (h) {
          var svc = 'KUBE-SVC-' + h[0];
          var linhas = ['<span class="c"># iptables-save -t nat (trecho)</span>'];
          linhas.push('-A KUBE-SERVICES -d ' + st.ip + '/32 -p tcp -m comment --comment "' + esc(nome) + ' cluster IP" -m tcp --dport ' + st.p + ' -j <span class="t">' + svc + '</span>');
          eps.forEach(function (e, i) {
            var sep = 'KUBE-SEP-' + h[i + 1];
            var prob = i < eps.length - 1 ? ' -m statistic --mode random --probability <span class="v">' + probIptables(eps.length - i) + '</span>' : '';
            linhas.push('-A <span class="t">' + svc + '</span> -m comment --comment "' + esc(nome) + ' -&gt; ' + e + '"' + prob + ' -j ' + sep);
          });
          eps.forEach(function (e, i) {
            var sep = 'KUBE-SEP-' + h[i + 1];
            var ip = e.split(':')[0];
            linhas.push('-A ' + sep + ' -s ' + ip + '/32 -m comment --comment "' + esc(nome) + '" -j KUBE-MARK-MASQ');
            linhas.push('-A ' + sep + ' -p tcp -m comment --comment "' + esc(nome) + '" -m tcp -j DNAT --to-destination <span class="v">' + e + '</span>');
          });
          saida.innerHTML = linhas.join('\n');
          var tab = el('table', { class: 'lblab-tabela' }, [el('tr', {}, [el('th', { text: 'regra' }), el('th', { text: 'probabilidade na regra' }), el('th', { text: 'chance de chegar nela' }), el('th', { text: 'chance final' })])]);
          var resta = 1;
          eps.forEach(function (e, i) {
            var p = i < eps.length - 1 ? 1 / (eps.length - i) : 1;
            tab.appendChild(el('tr', {}, [el('td', { text: e }), el('td', { text: i < eps.length - 1 ? '1/' + (eps.length - i) : 'sempre' }), el('td', { text: LB.pct(resta, 1) }), el('td', { class: 'destaque', text: LB.pct(resta * p, 1) })]));
            resta *= 1 - p;
          });
          tabela.textContent = ''; tabela.appendChild(tab);
          nota.innerHTML = 'As regras são avaliadas em ordem, e a primeira que casa leva o pacote. Por isso a probabilidade sobe a cada linha: 1/' + eps.length + ', depois 1/' + (eps.length - 1) + ' do que sobrou, até a última, que pega tudo. No fim cada pod fica com 1/' + eps.length + '. Isso só acontece no primeiro pacote da conexão; o resto segue a entrada do conntrack. Os nomes das chains são o SHA-256 de namespace/nome:porta mais o protocolo (e, nas chains de cada pod, mais o endereço dele), em base32, cortado em 16 caracteres, igual ao que o kube-proxy faz.';
        });
      } else if (st.modo === 'ipvs') {
        var l = ['<span class="c"># ipvsadm -Ln -t ' + st.ip + ':' + st.p + '</span>', 'Prot LocalAddress:Port Scheduler Flags', '  -&gt; RemoteAddress:Port           Forward Weight ActiveConn InActConn', 'TCP  <span class="t">' + st.ip + ':' + st.p + '</span> <span class="v">rr</span>'];
        eps.forEach(function (e) { l.push('  -&gt; ' + (e + '                              ').slice(0, 28) + ' Masq    1      0          0'); });
        saida.innerHTML = l.join('\n');
        tabela.textContent = '';
        nota.innerHTML = 'No modo IPVS o Service vira um servidor virtual do LVS no kernel, com uma tabela hash em vez de uma lista de regras, e dá para escolher o algoritmo (<code>rr</code>, <code>lc</code>, <code>sh</code>, <code>mh</code>...). O kube-proxy ainda usa iptables para mascaramento e filtros, mas a decisão de para qual pod vai é do LVS.';
      } else {
        var base = st.ns + '/' + st.svc + '/tcp/' + st.porta;
        hash16(base, 8).then(function (h) {
          var cadeia = 'service-' + h + '-' + base;
          var mapa = eps.map(function (e, i) { var p = e.split(':'); return i + ' : ' + p[0] + ' . ' + p[1]; }).join(', ');
          saida.innerHTML = ['<span class="c"># nft list table ip kube-proxy (trecho)</span>',
            'map service-ips {',
            '\ttype ipv4_addr . inet_proto . inet_service : verdict',
            '\telements = { ' + st.ip + ' . tcp . ' + st.p + ' : goto <span class="t">' + esc(cadeia) + '</span> }',
            '}',
            '',
            'chain <span class="t">' + esc(cadeia) + '</span> {',
            eps.length === 1 ? '\tmeta l4proto tcp dnat to <span class="v">' + eps[0] + '</span>' : '\tmeta l4proto tcp dnat ip addr . port to <span class="v">numgen random mod ' + eps.length + '</span> map { ' + mapa + ' }',
            '}'].join('\n');
          tabela.textContent = '';
          nota.innerHTML = 'No nftables o Service inteiro é uma consulta num mapa (verdict map) e uma linha com <code>numgen random mod ' + eps.length + '</code>, que sorteia o pod direto. Sem cadeia de probabilidades, e o custo de achar o Service não cresce com o número de Services. É o formato do kube-proxy a partir da 1.36 (antes, cada pod tinha uma chain própria), e a saída aqui é resumida: a real tem também as regras de mascaramento e de afinidade.';
        });
      }
    }

    raiz.appendChild(LB.abas([['iptables', 'iptables'], ['ipvs', 'IPVS'], ['nftables', 'nftables']], st.modo, function (v) { st.modo = v; atualiza(); }));
    var cNs = el('input', { type: 'text', value: st.ns }), cSvc = el('input', { type: 'text', value: st.svc });
    [cNs, cSvc].forEach(function (c) {
      c.addEventListener('input', function () {
        st.ns = cNs.value.trim().toLowerCase().replace(/[^a-z0-9-]/g, '') || 'default';
        st.svc = cSvc.value.trim().toLowerCase().replace(/[^a-z0-9-]/g, '') || 'web';
        atualiza();
      });
    });
    raiz.appendChild(el('div', { class: 'lblab-form' }, [
      LB.campo('Namespace', cNs), LB.campo('Service', cSvc),
      LB.faixa({ rotulo: 'Pods prontos (endpoints)', min: 1, max: 8, valor: st.n, mostra: String, aoMudar: function (v) { st.n = v; atualiza(); } })
    ]));
    raiz.appendChild(saida);
    raiz.appendChild(tabela);
    raiz.appendChild(nota);
    atualiza();
  };

  // ------------------------------------------------------------ Gateway API
  var CENARIOS = {
    canary: {
      nome: 'Canary 90/10',
      regras: [{ matches: [{ path: ['PathPrefix', '/'] }], backends: [['loja-v1', 90], ['loja-v2', 10]] }],
      req: { metodo: 'GET', path: '/produtos/42', headers: '' }
    },
    header: {
      nome: 'Por cabeçalho',
      regras: [
        { matches: [{ path: ['PathPrefix', '/'], headers: [['x-canary', 'sim']] }], backends: [['loja-v2', 1]] },
        { matches: [{ path: ['PathPrefix', '/'] }], backends: [['loja-v1', 1]] }
      ],
      req: { metodo: 'GET', path: '/carrinho', headers: 'x-canary: sim' }
    },
    precedencia: {
      nome: 'Precedência de caminho',
      regras: [
        { matches: [{ path: ['PathPrefix', '/'] }], backends: [['web', 1]] },
        { matches: [{ path: ['PathPrefix', '/api'] }], backends: [['api', 1]] },
        { matches: [{ path: ['PathPrefix', '/api/v2'] }], backends: [['api-v2', 1]] },
        { matches: [{ path: ['Exact', '/api/v2/health'] }], backends: [['health', 1]] },
        { matches: [{ path: ['PathPrefix', '/api'], method: 'POST' }], backends: [['api-escrita', 1]] }
      ],
      req: { metodo: 'GET', path: '/api/v2/pedidos', headers: '' }
    }
  };

  function casaPrefixo(prefixo, path) {
    if (prefixo === '/') return true;
    var p = prefixo.replace(/\/$/, '');
    return path === p || path.indexOf(p + '/') === 0;
  }

  // Ordem de precedência da especificação: Exact antes de PathPrefix,
  // prefixo mais longo, depois método, depois mais cabeçalhos.
  function chave(m) {
    return [m.path[0] === 'Exact' ? 1 : 0, m.path[1].length, m.method ? 1 : 0, (m.headers || []).length];
  }
  function compara(a, b) {
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i] - a[i];
    return 0;
  }

  LB.labs.gateway = function (raiz) {
    var st = { cen: 'canary' };
    var yaml = el('pre', { class: 'lblab-saida' });
    var metodo = LB.escolha([['GET', 'GET'], ['POST', 'POST'], ['DELETE', 'DELETE']], 'GET', function () { avalia(); });
    var path = el('input', { type: 'text', value: '' });
    var headers = el('input', { type: 'text', value: '', placeholder: 'nome: valor, outro: valor' });
    var resultado = el('div', {});
    path.addEventListener('input', avalia); headers.addEventListener('input', avalia);

    function mostraYaml() {
      var c = CENARIOS[st.cen];
      var l = ['apiVersion: gateway.networking.k8s.io/v1', 'kind: HTTPRoute', 'metadata:', '  name: loja', 'spec:', '  parentRefs:', '  - name: gateway-publico', '  hostnames: ["loja.exemplo.com"]', '  rules:'];
      c.regras.forEach(function (r) {
        l.push('  - matches:');
        r.matches.forEach(function (m) {
          l.push('    - path: { type: ' + m.path[0] + ', value: <span class="v">' + m.path[1] + '</span> }');
          if (m.method) l.push('      method: ' + m.method);
          if (m.headers) { l.push('      headers:'); m.headers.forEach(function (h) { l.push('      - { name: ' + h[0] + ', value: "' + h[1] + '" }'); }); }
        });
        l.push('    backendRefs:');
        r.backends.forEach(function (b) { l.push('    - { name: <span class="t">' + b[0] + '</span>, port: 8080' + (r.backends.length > 1 ? ', weight: ' + b[1] : '') + ' }'); });
      });
      yaml.innerHTML = l.join('\n');
    }

    function avalia() {
      var c = CENARIOS[st.cen];
      var p = path.value.trim() || '/';
      var hs = {};
      headers.value.split(',').forEach(function (par) {
        var i = par.indexOf(':');
        if (i > 0) hs[par.slice(0, i).trim().toLowerCase()] = par.slice(i + 1).trim();
      });
      var candidatos = [];
      c.regras.forEach(function (r, ri) {
        r.matches.forEach(function (m) {
          var ok = (m.path[0] === 'Exact' ? p === m.path[1] : casaPrefixo(m.path[1], p)) &&
            (!m.method || m.method === metodo.value) &&
            (m.headers || []).every(function (h) { return hs[h[0]] === h[1]; });
          candidatos.push({ r: r, ri: ri, m: m, ok: ok });
        });
      });
      var casaram = candidatos.filter(function (x) { return x.ok; });
      casaram.sort(function (a, b) { return compara(chave(a.m), chave(b.m)) || a.ri - b.ri; });
      resultado.textContent = '';
      var tab = el('table', { class: 'lblab-tabela' }, [el('tr', {}, [el('th', { text: 'regra' }), el('th', { text: 'casou?' }), el('th', { text: 'destino' })])]);
      candidatos.forEach(function (x) {
        var desc = x.m.path[0] + ' ' + x.m.path[1] + (x.m.method ? ' + ' + x.m.method : '') + (x.m.headers ? ' + ' + x.m.headers.map(function (h) { return h[0] + '=' + h[1]; }).join(',') : '');
        var venc = casaram[0] === x;
        tab.appendChild(el('tr', {}, [el('td', { text: desc }), el('td', { class: venc ? 'destaque' : '', text: x.ok ? (venc ? 'sim, e venceu' : 'sim') : 'não' }), el('td', { text: x.r.backends.map(function (b) { return b[0]; }).join(' / ') })]));
      });
      resultado.appendChild(el('div', { class: 'lblab-rolagem' }, [tab]));
      if (!casaram.length) {
        resultado.appendChild(LB.nota('Nenhuma regra casou: o gateway responde <strong>404</strong>.'));
        return;
      }
      var v = casaram[0], bs = v.r.backends;
      if (bs.length > 1) {
        var total = bs.reduce(function (a, b) { return a + b[1]; }, 0);
        var r = LB.rng(42), cont = {};
        for (var i = 0; i < 1000; i++) {
          var x = r() * total, acc = 0;
          for (var k = 0; k < bs.length; k++) { acc += bs[k][1]; if (x < acc) { cont[bs[k][0]] = (cont[bs[k][0]] || 0) + 1; break; } }
        }
        var barras = el('div', { class: 'lblab-barras' });
        bs.forEach(function (b) {
          var br = LB.barra(b[0]);
          br.define((cont[b[0]] || 0) / 1000, LB.n(cont[b[0]] || 0) + ' de 1.000', b[0].indexOf('v2') >= 0 ? 'b' : '');
          barras.appendChild(br.raiz);
        });
        resultado.appendChild(LB.nota('1.000 requisições iguais a essa, divididas pelos pesos ' + bs.map(function (b) { return b[1]; }).join('/') + ':'));
        resultado.appendChild(barras);
      } else {
        var motivo = casaram.length > 1 ? ' Mais de uma regra casou. A especificação desempata nesta ordem: caminho Exact antes de PathPrefix, prefixo mais longo, regra com método, regra com mais cabeçalhos.' : '';
        resultado.appendChild(LB.nota('Vai para <strong>' + bs[0][0] + '</strong>.' + motivo));
      }
    }

    function carrega(k) {
      st.cen = k;
      var c = CENARIOS[k];
      path.value = c.req.path; headers.value = c.req.headers; metodo.value = c.req.metodo;
      mostraYaml(); avalia();
    }

    raiz.appendChild(LB.abas(Object.keys(CENARIOS).map(function (k) { return [k, CENARIOS[k].nome]; }), st.cen, carrega));
    raiz.appendChild(yaml);
    raiz.appendChild(el('div', { class: 'lblab-form', style: 'margin-top:12px' }, [LB.campo('Método', metodo, 'curto'), LB.campo('Caminho', path), LB.campo('Cabeçalhos', headers)]));
    raiz.appendChild(resultado);
    carrega('canary');
  };

  // ------------------------------------------------------------ token bucket
  LB.labs.tokenbucket = function (raiz) {
    var st = { cap: 20, taxa: 5, chegada: 4, tokens: 20, t: 0, prox: 0, seg: [], atual: { ok: 0, nao: 0 }, rajada: 0 };
    var sorteio = LB.rng(9);
    var palco = svg('svg', { class: 'lblab-palco', viewBox: '0 0 640 200', role: 'img', 'aria-label': 'Balde de tokens e requisições aceitas e recusadas por segundo' });
    var balde = svg('rect', { x: 30, y: 30, width: 70, height: 140, rx: 6, class: 'cartao' });
    var nivel = svg('rect', { x: 32, y: 168, width: 66, height: 0, rx: 4, class: 'tinta' });
    var txtTok = svg('text', { x: 65, y: 190, 'text-anchor': 'middle', 'font-size': 12, class: 'mono', text: '' });
    palco.appendChild(balde); palco.appendChild(nivel); palco.appendChild(txtTok);
    palco.appendChild(svg('text', { x: 65, y: 20, 'text-anchor': 'middle', 'font-size': 12, class: 'fraco', text: 'balde' }));
    var gBarras = svg('g');
    palco.appendChild(gBarras);
    palco.appendChild(svg('text', { x: 140, y: 20, 'font-size': 12, class: 'fraco', text: 'últimos 30 segundos: aceitas e recusadas (429)' }));
    var mOk = LB.metrica('aceitas'), mNao = LB.metrica('recusadas (429)');
    var tot = { ok: 0, nao: 0 };

    function chega() {
      if (st.tokens >= 1) { st.tokens -= 1; st.atual.ok++; tot.ok++; } else { st.atual.nao++; tot.nao++; }
    }

    function passo(dt) {
      st.t += dt;
      st.tokens = Math.min(st.cap, st.tokens + st.taxa * dt / 1000);
      if (!st.prox) st.prox = st.t;
      while (st.prox <= st.t) {
        chega();
        st.prox += -Math.log(1 - sorteio()) * 1000 / Math.max(0.1, st.chegada);
      }
      while (st.rajada > 0) { chega(); st.rajada--; }
      if (st.t >= 1000) {
        st.t -= 1000;
        st.seg.push(st.atual); st.atual = { ok: 0, nao: 0 };
        if (st.seg.length > 30) st.seg.shift();
        desenhaBarras();
        mOk.define(LB.n(tot.ok), 'ok'); mNao.define(LB.n(tot.nao), tot.nao ? 'erro' : '');
      }
      nivel.setAttribute('height', (136 * st.tokens / st.cap).toFixed(1));
      nivel.setAttribute('y', (168 - 136 * st.tokens / st.cap).toFixed(1));
      txtTok.textContent = LB.n(Math.floor(st.tokens)) + ' / ' + st.cap;
    }

    function desenhaBarras() {
      gBarras.textContent = '';
      var max = Math.max(10, Math.max.apply(null, st.seg.map(function (s) { return s.ok + s.nao; })));
      st.seg.forEach(function (s, i) {
        var x = 140 + i * 16.4, hOk = 140 * s.ok / max, hNao = 140 * s.nao / max;
        gBarras.appendChild(svg('rect', { x: x, y: 170 - hOk, width: 12, height: hOk, class: 'tinta' }));
        gBarras.appendChild(svg('rect', { x: x, y: 170 - hOk - hNao, width: 12, height: hNao, class: 'erro' }));
      });
    }

    raiz.appendChild(el('div', { class: 'lblab-form' }, [
      LB.faixa({ rotulo: 'Tamanho do balde (rajada)', min: 1, max: 60, valor: st.cap, mostra: function (v) { return v + ' tokens'; }, aoMudar: function (v) { st.cap = v; st.tokens = Math.min(st.tokens, v); } }),
      LB.faixa({ rotulo: 'Reposição', min: 1, max: 30, valor: st.taxa, mostra: function (v) { return v + ' tokens/s'; }, aoMudar: function (v) { st.taxa = v; } }),
      LB.faixa({ rotulo: 'Tráfego do cliente', min: 0, max: 30, valor: st.chegada, mostra: function (v) { return v + ' req/s'; }, aoMudar: function (v) { st.chegada = v; } })
    ]));
    raiz.appendChild(el('div', { class: 'lblab-botoes' }, [LB.botao('Mandar rajada de 40', function () { st.rajada += 40; })]));
    raiz.appendChild(palco);
    raiz.appendChild(el('div', { class: 'lblab-metricas' }, [mOk.raiz, mNao.raiz]));
    raiz.appendChild(LB.nota('O balde enche a uma taxa fixa até o limite. Cada requisição gasta um token; sem token, a resposta é 429. O tamanho do balde decide quanta rajada passa, a reposição decide a média que passa no longo prazo.'));
    LB.laco(raiz, passo);
  };

  // ------------------------------------------------------------ linha do tempo
  LB.labs.linha = function (raiz) {
    var dados = LB.linhaDoTempo || [];
    var CATS = [['todas', 'Tudo'], ['web', 'Web e protocolos'], ['hw', 'Hardware'], ['sw', 'Software'], ['kernel', 'Kernel'], ['alg', 'Algoritmos'], ['escala', 'Hyperscalers e nuvem'], ['k8s', 'Kubernetes']];
    var COR = { web: 'var(--lb-fila)', hw: 'var(--lb-tinta-2)', sw: 'var(--lb-tinta)', kernel: 'var(--lb-aviso)', alg: 'var(--secondary)', escala: 'var(--lb-ok)', k8s: 'var(--lb-erro)' };
    var lista = el('ol', { class: 'lblab-tempo' });
    dados.forEach(function (d) {
      var li = el('li', { 'data-cat': d[1], style: '--cor:' + COR[d[1]] }, [
        el('span', { class: 'ano', text: d[0] }), el('span', { class: 'oque', text: d[2] }),
        el('span', { class: 'detalhe', html: d[3] })
      ]);
      lista.appendChild(li);
    });
    raiz.appendChild(LB.abas(CATS, 'todas', function (c) {
      Array.prototype.forEach.call(lista.children, function (li) { li.hidden = c !== 'todas' && li.dataset.cat !== c; });
    }));
    raiz.appendChild(lista);
  };
})();
