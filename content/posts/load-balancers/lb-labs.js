/* Quadros interativos do post de load balancers: DNS round robin, C10K,
   hashing, weighted round robin, bolas e caixas, caminho do pacote, HTTP/2,
   portas efêmeras e o limite de uma máquina. */
(function () {
  'use strict';
  var LB = window.LB, el = LB.el, svg = LB.svg;

  function cores(n) {
    var lista = [];
    for (var i = 0; i < n; i++) lista.push('hsl(' + Math.round((i * 360 / n + 185) % 360) + ' 55% 48%)');
    return lista;
  }

  // ------------------------------------------------------------ DNS round robin
  // Resolvedores grandes e pequenos guardam a resposta pelo TTL. O servidor
  // autoritativo gira a ordem dos endereços a cada consulta e o cliente usa o
  // primeiro. O tráfego de cada servidor depende de qual resolvedor perguntou
  // por último, não do número de servidores.
  LB.labs.dnsrr = function (raiz) {
    var RESOLV = [
      ['Operadora A', 0.34], ['Operadora B', 0.22], ['Resolvedor público 1', 0.16],
      ['Operadora C', 0.11], ['Resolvedor público 2', 0.07], ['Operadora D', 0.05],
      ['Empresa X', 0.03], ['Universidade', 0.02]
    ];
    var SERV = ['192.0.2.10', '192.0.2.11', '192.0.2.12'];
    var st = { ttl: 300, evento: 'cai', semente: 7 };
    var cor = ['var(--lb-tinta)', 'var(--lb-tinta-2)', 'var(--lb-fila)'];

    function simula() {
      var r = LB.rng(st.semente);
      var T = st.ttl * 4, passo = Math.max(1, Math.round(T / 160));
      var tEvento = st.ttl * 1.3;
      var giro = 0;
      var estado = RESOLV.map(function () { return { primeiro: 0, expira: r() * st.ttl }; });
      estado.forEach(function (e) { e.primeiro = giro++ % 3; });
      var serie = [];
      var falhaMax = 0, ultimoNoMorto = null, picoMax = 0;
      for (var t = 0; t <= T; t += passo) {
        var noDns = st.evento === 'remove' && t >= tEvento ? [0, 2] : [0, 1, 2];
        var vivo = st.evento === 'cai' && t >= tEvento ? [true, false, true] : [true, true, true];
        var parte = [0, 0, 0], falha = 0;
        estado.forEach(function (e, i) {
          if (t >= e.expira) {
            // nova consulta ao autoritativo: o primeiro endereço gira
            e.primeiro = noDns[giro++ % noDns.length];
            e.expira = t + st.ttl;
          }
          var peso = RESOLV[i][1];
          if (!vivo[e.primeiro]) falha += peso;
          parte[e.primeiro] += peso;
        });
        if (parte[1] > 0 && t >= tEvento) ultimoNoMorto = t;
        falhaMax = Math.max(falhaMax, falha);
        picoMax = Math.max(picoMax, parte[0], parte[1], parte[2]);
        serie.push({ t: t, parte: parte, falha: falha });
      }
      return { serie: serie, T: T, tEvento: tEvento, falhaMax: falhaMax, ultimo: ultimoNoMorto, pico: picoMax };
    }

    var palco = svg('svg', { class: 'lblab-palco', viewBox: '0 0 640 250', role: 'img', 'aria-label': 'Fatia do tráfego de cada servidor ao longo do tempo' });
    var resumo = el('div', { class: 'lblab-metricas' });
    var mPico = LB.metrica('maior fatia'), mFalha = LB.metrica('usuários com erro'), mDreno = LB.metrica('192.0.2.11 recebe tráfego até');
    resumo.appendChild(mPico.raiz); resumo.appendChild(mFalha.raiz); resumo.appendChild(mDreno.raiz);

    function desenha() {
      var s = simula();
      palco.textContent = '';
      var x0 = 46, x1 = 606, y0 = 14, y1 = 210;
      var X = function (t) { return x0 + (x1 - x0) * t / s.T; };
      var Y = function (f) { return y1 - (y1 - y0) * f; };
      [0, 0.25, 0.5, 0.75, 1].forEach(function (f) {
        palco.appendChild(svg('line', { x1: x0, x2: x1, y1: Y(f), y2: Y(f), class: 'fio' }));
        palco.appendChild(svg('text', { x: x0 - 6, y: Y(f) + 4, 'text-anchor': 'end', 'font-size': 11, class: 'fraco mono', text: Math.round(f * 100) + '%' }));
      });
      [0, 1, 2].forEach(function (k) {
        var d = s.serie.map(function (p, i) { return (i ? 'L' : 'M') + X(p.t).toFixed(1) + ',' + Y(p.parte[k]).toFixed(1); }).join(' ');
        palco.appendChild(svg('path', { d: d, fill: 'none', stroke: cor[k], 'stroke-width': 2.4 }));
      });
      var df = s.serie.map(function (p, i) { return (i ? 'L' : 'M') + X(p.t).toFixed(1) + ',' + Y(p.falha).toFixed(1); }).join(' ');
      palco.appendChild(svg('path', { d: df, fill: 'none', stroke: 'var(--lb-erro)', 'stroke-width': 2, 'stroke-dasharray': '4 4' }));
      palco.appendChild(svg('line', { x1: X(s.tEvento), x2: X(s.tEvento), y1: y0, y2: y1, stroke: 'var(--secondary)', 'stroke-dasharray': '2 4' }));
      palco.appendChild(svg('text', { x: X(s.tEvento) + 5, y: y0 + 12, 'font-size': 11.5, class: 'fraco', text: st.evento === 'cai' ? '192.0.2.11 cai' : '192.0.2.11 sai do DNS' }));
      for (var k = 0; k <= 4; k++) {
        palco.appendChild(svg('text', { x: X(st.ttl * k), y: 232, 'text-anchor': 'middle', 'font-size': 11, class: 'fraco mono', text: k ? k + '×TTL' : '0' }));
      }
      mPico.define(LB.pct(s.pico), s.pico > 0.5 ? 'erro' : s.pico > 0.4 ? 'aviso' : '');
      mFalha.define(st.evento === 'cai' ? LB.pct(s.falhaMax) : '0%', st.evento === 'cai' && s.falhaMax ? 'erro' : 'ok');
      if (st.evento === 'cai') mDreno.define('sempre', 'erro');
      else mDreno.define(s.ultimo == null ? '–' : '+' + LB.n((s.ultimo - s.tEvento)) + ' s', '');
    }

    var form = el('div', { class: 'lblab-form' }, [
      LB.faixa({ rotulo: 'TTL do registro A', min: 30, max: 3600, passo: 30, valor: st.ttl, mostra: function (v) { return v + ' s'; }, aoMudar: function (v) { st.ttl = v; desenha(); } }),
      LB.campo('O que acontece com 192.0.2.11', LB.escolha([['cai', 'cai sem aviso'], ['remove', 'sai do DNS (manutenção)']], st.evento, function (v) { st.evento = v; desenha(); })),
      el('div', { class: 'lblab-botoes' }, [LB.botao('Sortear outros horários', function () { st.semente++; desenha(); }, 'sec')])
    ]);
    raiz.appendChild(form);
    raiz.appendChild(palco);
    raiz.appendChild(el('div', { class: 'lblab-legenda' }, [
      el('span', { style: '--cor:' + cor[0], text: '192.0.2.10' }),
      el('span', { style: '--cor:' + cor[1], text: '192.0.2.11' }),
      el('span', { style: '--cor:' + cor[2], text: '192.0.2.12' }),
      el('span', { style: '--cor: var(--lb-erro)', text: 'usuários mandados para um IP morto' })
    ]));
    raiz.appendChild(resumo);
    raiz.appendChild(LB.nota('Oito resolvedores, do que atende 34% dos usuários ao que atende 2%. Cada um pergunta de novo quando o TTL vence, e o autoritativo responde com a lista girada. O cliente usa o primeiro endereço da lista. O modelo é otimista: assume que todo resolvedor respeita o TTL e que nenhum cliente guarda a resposta por conta própria.'));
    desenha();
  };

  // ------------------------------------------------------------ C10K
  LB.labs.c10k = function (raiz) {
    var MODELOS = {
      processo: { nome: 'Um processo por conexão (prefork)', mem: 4 * 1024 * 1024, varre: 'um', limite: null },
      thread: { nome: 'Uma thread por conexão', mem: 80 * 1024, varre: 'um', limite: null },
      select: { nome: 'Uma thread com select()', mem: 2 * 1024, varre: 'todos', limite: 1024 },
      poll: { nome: 'Uma thread com poll()', mem: 2 * 1024, varre: 'todos', limite: null },
      epoll: { nome: 'Uma thread com epoll / kqueue', mem: 2 * 1024, varre: 'prontos', limite: null }
    };
    var KERNEL = 4 * 1024;
    var st = { modelo: 'thread', exp: 4, ativos: 0.01 };
    var mMem = LB.metrica('memória estimada'), mVarre = LB.metrica('descritores olhados por rodada'),
      mUteis = LB.metrica('com dado para ler'), mTrocas = LB.metrica('fluxos acordados por rodada');
    var aviso = el('p', { class: 'lblab-nota' });
    var palco = svg('svg', { class: 'lblab-palco', viewBox: '0 0 640 170', role: 'img', 'aria-label': 'Amostra de conexões e quais o servidor precisa olhar' });
    var pontos = [];
    for (var i = 0; i < 400; i++) {
      var c = svg('circle', { cx: 16 + (i % 40) * 15.6, cy: 14 + Math.floor(i / 40) * 15.6, r: 4.2, class: 'cliente' });
      palco.appendChild(c); pontos.push(c);
    }
    var cursor = svg('rect', { x: 0, y: 0, width: 14, height: 14, rx: 3, fill: 'none', stroke: 'var(--lb-tinta)', 'stroke-width': 2 });
    palco.appendChild(cursor);

    function n() { return Math.round(Math.pow(10, st.exp)); }

    function calcula() {
      var m = MODELOS[st.modelo], conns = n();
      var prontos = Math.max(1, Math.round(conns * st.ativos));
      var memApp = st.modelo === 'processo' || st.modelo === 'thread' ? m.mem * conns : m.mem * conns + 8 * 1024 * 1024;
      var mem = memApp + KERNEL * conns;
      mMem.define(LB.bytes(mem), mem > 64 * Math.pow(1024, 3) ? 'erro' : mem > 8 * Math.pow(1024, 3) ? 'aviso' : 'ok');
      var varre = m.varre === 'todos' ? conns : m.varre === 'prontos' ? prontos : 1;
      mVarre.define(m.varre === 'um' ? '1 por thread' : LB.n(varre), m.varre === 'todos' && conns > 5000 ? 'erro' : 'ok');
      mUteis.define(LB.n(prontos));
      mTrocas.define(m.varre === 'um' ? LB.n(prontos) : '1', m.varre === 'um' && prontos > 200 ? 'aviso' : '');
      var txt = '';
      if (m.limite && conns > m.limite) txt = '<strong>Não funciona:</strong> o select() usa um bitmap de tamanho fixo, FD_SETSIZE, que no glibc é 1024. Descritor acima disso nem cabe na chamada.';
      else if (st.modelo === 'select' || st.modelo === 'poll') txt = 'A cada rodada o programa entrega a lista inteira para o kernel, o kernel confere uma por uma e devolve a lista, e o programa confere de novo para achar quais acordaram. Com ' + LB.n(conns) + ' conexões e ' + LB.n(prontos) + ' prontas, ' + LB.pct(1 - prontos / conns, 1) + ' do trabalho é olhar quem não tem nada.';
      else if (st.modelo === 'epoll') txt = 'O interesse é registrado uma vez (epoll_ctl) e o kernel mantém a lista de prontos. Cada epoll_wait devolve só os ' + LB.n(prontos) + ' que têm algo, então o custo acompanha a atividade, não o número de conexões abertas.';
      else txt = 'Cada conexão tem seu próprio fluxo de execução, que passa quase o tempo todo bloqueado esperando dado. É o modelo mais simples de programar. O custo é a memória de cada ' + (st.modelo === 'processo' ? 'processo' : 'pilha') + ' e uma troca de contexto para cada conexão que recebe dado: com ' + LB.n(prontos) + ' prontas, são ' + LB.n(prontos) + ' fluxos acordando a cada rodada, contra um só no modelo de eventos.';
      aviso.innerHTML = txt + ' <span>(Estimativas: ' + (st.modelo === 'processo' ? '4 MiB privados por processo' : st.modelo === 'thread' ? '64 KiB de pilha tocada mais 16 KiB do kernel por thread' : '2 KiB de estado por conexão no programa') + ', mais uns 4 KiB do kernel por socket ocioso.)</span>';
    }

    var fase = 0;
    function anima(dt) {
      var m = MODELOS[st.modelo], conns = n();
      var mostrados = Math.min(400, conns);
      var prontosFrac = st.ativos;
      fase += dt;
      var tick = Math.floor(fase / 900);
      var r = LB.rng(tick * 31 + 7);
      for (var i = 0; i < 400; i++) {
        var p = pontos[i];
        if (i >= mostrados) { p.style.display = 'none'; continue; }
        p.style.display = '';
        var pronto = r() < Math.max(prontosFrac, 1 / mostrados);
        p.setAttribute('class', pronto ? 'tinta2' : 'cliente');
        p.setAttribute('r', pronto ? 5.2 : 3.6);
      }
      if (m.varre === 'todos') {
        var k = Math.floor((fase % 900) / 900 * mostrados);
        cursor.style.display = '';
        cursor.setAttribute('x', 9 + (k % 40) * 15.6); cursor.setAttribute('y', 7 + Math.floor(k / 40) * 15.6);
      } else cursor.style.display = 'none';
    }

    raiz.appendChild(el('div', { class: 'lblab-form' }, [
      LB.campo('Modelo do servidor', LB.escolha(Object.keys(MODELOS).map(function (k) { return [k, MODELOS[k].nome]; }), st.modelo, function (v) { st.modelo = v; calcula(); })),
      LB.faixa({ rotulo: 'Conexões abertas', min: 1, max: 6, passo: 0.25, valor: st.exp, mostra: function () { return LB.n(n()); }, aoMudar: function (v) { st.exp = v; calcula(); } }),
      LB.faixa({ rotulo: 'Com dado chegando a cada instante', min: 0.001, max: 1, passo: 0.001, valor: st.ativos, mostra: function (v) { return LB.pct(v, 1); }, aoMudar: function (v) { st.ativos = v; calcula(); } })
    ]));
    raiz.appendChild(palco);
    raiz.appendChild(el('div', { class: 'lblab-legenda' }, [
      el('span', { style: '--cor: var(--secondary)', text: 'conexão parada' }),
      el('span', { style: '--cor: var(--lb-tinta-2)', text: 'conexão com dado para ler' }),
      el('span', { style: '--cor: var(--lb-tinta)', text: 'onde o select/poll está olhando' }),
      el('span', { text: 'até 400 conexões desenhadas' })
    ]));
    raiz.appendChild(el('div', { class: 'lblab-metricas' }, [mMem.raiz, mVarre.raiz, mUteis.raiz, mTrocas.raiz]));
    raiz.appendChild(aviso);
    calcula();
    LB.laco(raiz, anima);
  };

  // ------------------------------------------------------------ hashing
  var MASK64 = (1n << 64n) - 1n;
  function jump(chave, n) {
    var k = BigInt(chave) & MASK64, b = -1, j = 0;
    while (j < n) {
      b = j;
      k = (k * 2862933555777941757n + 1n) & MASK64;
      j = Math.floor((b + 1) * (2147483648 / (Number(k >> 33n) + 1)));
    }
    return b;
  }

  function maglevTabela(nomes, M) {
    var N = nomes.length, tabela = new Int32Array(M).fill(-1);
    var off = nomes.map(function (s) { return LB.fnv(s, 0x12345) % M; });
    var skip = nomes.map(function (s) { return LB.fnv(s, 0x6789a) % (M - 1) + 1; });
    var prox = new Array(N).fill(0), cheio = 0;
    while (true) {
      for (var i = 0; i < N; i++) {
        var c = (off[i] + prox[i] * skip[i]) % M;
        while (tabela[c] >= 0) { prox[i]++; c = (off[i] + prox[i] * skip[i]) % M; }
        tabela[c] = i; prox[i]++; cheio++;
        if (cheio === M) return tabela;
      }
    }
  }

  LB.labs.hash = function (raiz) {
    var CHAVES = 2000, M = 5003;
    var st = { metodo: 'modulo', nomes: ['srv-1', 'srv-2', 'srv-3', 'srv-4'], vnodes: 100, seq: 4, ultima: null, antes: null };
    var chaves = [];
    for (var i = 0; i < CHAVES; i++) chaves.push('usuario-' + i);
    var hashes = chaves.map(function (c) { return LB.fnv(c); });

    function mapeia(nomes, metodo) {
      var N = nomes.length;
      if (!N) return [];
      if (metodo === 'modulo') return hashes.map(function (h) { return h % N; });
      if (metodo === 'rendezvous') {
        return chaves.map(function (c) {
          var melhor = 0, mv = -1;
          for (var i = 0; i < N; i++) { var v = LB.fnv(c + '|' + nomes[i]); if (v > mv) { mv = v; melhor = i; } }
          return melhor;
        });
      }
      if (metodo === 'jump') return hashes.map(function (h, i) { return jump(BigInt(h) * 4294967311n + BigInt(i), N); });
      if (metodo === 'maglev') {
        var tab = maglevTabela(nomes, M);
        return hashes.map(function (h) { return tab[h % M]; });
      }
      var pts = [];
      nomes.forEach(function (s, i) { for (var v = 0; v < st.vnodes; v++) pts.push({ h: LB.fnv(s + '#' + v), i: i }); });
      pts.sort(function (a, b) { return a.h - b.h; });
      return hashes.map(function (h) {
        var lo = 0, hi = pts.length;
        while (lo < hi) { var m = (lo + hi) >> 1; if (pts[m].h < h) lo = m + 1; else hi = m; }
        return pts[lo % pts.length].i;
      });
    }

    var palco = svg('svg', { class: 'lblab-palco', viewBox: '0 0 640 300', role: 'img', 'aria-label': 'Anel de hash com servidores e chaves' });
    var barras = el('div', { class: 'lblab-barras' });
    var mMov = LB.metrica('chaves que mudaram'), mIdeal = LB.metrica('mínimo possível'), mDesv = LB.metrica('maior carga ÷ média');
    var explica = el('p', { class: 'lblab-nota' });
    var botaoMeio;

    var TEXTO = {
      modulo: 'hash(chave) % N. Distribui bem, mas quando N muda quase toda chave muda de servidor: de N para N+1, só fica no lugar quem tem o mesmo resto nas duas divisões.',
      anel: 'Karger e outros, 1997. Servidores e chaves viram pontos num círculo, e cada chave fica com o primeiro servidor no sentido horário. Com poucos pontos por servidor a carga sai torta; os pontos virtuais corrigem isso.',
      rendezvous: 'Thaler e Ravishankar, 1996. Cada chave calcula uma nota para cada servidor e fica com a maior. Move o mínimo e não precisa de anel, mas custa N hashes por consulta.',
      jump: 'Lamping e Veach, Google, 2014. Cinco linhas de código, sem memória extra e com carga quase perfeita. A limitação: servidores são numerados, então só dá para tirar o último.',
      maglev: 'Eisenbud e outros, Google, 2016. Cada servidor preenche uma tabela de M posições seguindo sua própria permutação, em rodízio. A consulta é um índice na tabela, e a carga sai quase igual.'
    };

    function desenhaAnel(mapa) {
      palco.textContent = '';
      var N = st.nomes.length, cx = 150, cy = 150, R = 118;
      var cs = cores(Math.max(N, 1));
      palco.appendChild(svg('circle', { cx: cx, cy: cy, r: R, class: 'anel' }));
      if (st.metodo === 'anel') {
        st.nomes.forEach(function (s, i) {
          for (var v = 0; v < Math.min(st.vnodes, 60); v++) {
            var a = LB.fnv(s + '#' + v) / 4294967296 * Math.PI * 2;
            palco.appendChild(svg('line', { x1: cx + Math.cos(a) * (R - 9), y1: cy + Math.sin(a) * (R - 9), x2: cx + Math.cos(a) * (R + 9), y2: cy + Math.sin(a) * (R + 9), stroke: cs[i], 'stroke-width': 3 }));
          }
        });
      }
      for (var k = 0; k < 240; k++) {
        var a = hashes[k] / 4294967296 * Math.PI * 2;
        var mudou = st.antes && st.antes[k] != null && st.antes[k] !== mapa[k];
        palco.appendChild(svg('circle', { cx: cx + Math.cos(a) * (R - 26), cy: cy + Math.sin(a) * (R - 26), r: mudou ? 3.8 : 2.4, fill: cs[mapa[k]] || 'var(--secondary)', stroke: mudou ? 'var(--primary)' : 'none', 'stroke-width': 1 }));
      }
      palco.appendChild(svg('text', { x: cx, y: cy - 4, 'text-anchor': 'middle', 'font-size': 13, 'font-weight': 700, text: st.metodo === 'anel' ? 'anel' : 'chaves' }));
      palco.appendChild(svg('text', { x: cx, y: cy + 14, 'text-anchor': 'middle', 'font-size': 11, class: 'fraco', text: '240 de ' + LB.n(CHAVES) + ' chaves' }));
      st.nomes.forEach(function (s, i) {
        var y = 26 + i * 24;
        palco.appendChild(svg('rect', { x: 320, y: y - 11, width: 14, height: 14, rx: 3, fill: cs[i] }));
        palco.appendChild(svg('text', { x: 342, y: y + 1, 'font-size': 13, class: 'mono', text: s }));
      });
      palco.appendChild(svg('text', { x: 320, y: 290, 'font-size': 11.5, class: 'fraco', text: 'chave com contorno = mudou de servidor na última troca' }));
    }

    function atualiza() {
      var mapa = mapeia(st.nomes, st.metodo);
      var N = st.nomes.length, cont = new Array(N).fill(0);
      mapa.forEach(function (i) { cont[i]++; });
      var media = CHAVES / N, max = Math.max.apply(null, cont);
      barras.textContent = '';
      var cs = cores(N);
      st.nomes.forEach(function (s, i) {
        var b = LB.barra(s);
        b.define(cont[i] / (media * 2), LB.n(cont[i]));
        b.raiz.querySelector('i').style.background = cs[i];
        barras.appendChild(b.raiz);
      });
      mDesv.define(LB.n(max / media, 2) + '×', max / media > 1.3 ? 'aviso' : 'ok');
      if (st.antes && st.ultima) {
        var mov = 0;
        for (var k = 0; k < CHAVES; k++) if (st.antes[k] !== mapa[k]) mov++;
        mMov.define(LB.pct(mov / CHAVES, 1), mov / CHAVES > st.ultima.ideal * 1.6 ? 'erro' : 'ok');
        mIdeal.define(LB.pct(st.ultima.ideal, 1));
      } else { mMov.define('–'); mIdeal.define('–'); }
      desenhaAnel(mapa);
      explica.innerHTML = TEXTO[st.metodo];
      botaoMeio.disabled = st.nomes.length <= 1;
      return mapa;
    }

    function troca(novos, ideal) {
      st.antes = mapeia(st.nomes, st.metodo);
      var nomesAntes = st.nomes;
      st.nomes = novos;
      st.ultima = { ideal: ideal };
      // no jump, tirar do meio na prática renumera quem vem depois
      if (st.metodo === 'jump' && novos.length < nomesAntes.length) {
        var tirado = nomesAntes.filter(function (s) { return novos.indexOf(s) < 0; })[0];
        if (nomesAntes.indexOf(tirado) !== nomesAntes.length - 1) explica.dataset.aviso = '1';
      }
      var mapa = atualiza();
      // os índices de antes e depois são posições na lista; traduz para nomes
      var nomeAntes = st.antes.map(function (i) { return nomesAntes[i]; });
      var nomeDepois = mapa.map(function (i) { return st.nomes[i]; });
      var mov = 0;
      for (var k = 0; k < CHAVES; k++) if (nomeAntes[k] !== nomeDepois[k]) mov++;
      st.antes = st.antes.map(function (i, k) { return nomeAntes[k] === nomeDepois[k] ? mapa[k] : -1; });
      mMov.define(LB.pct(mov / CHAVES, 1), mov / CHAVES > ideal * 1.6 ? 'erro' : 'ok');
      desenhaAnel(mapa);
    }

    var vnodes = LB.faixa({ rotulo: 'Pontos virtuais por servidor', min: 1, max: 200, valor: st.vnodes, mostra: String, aoMudar: function (v) { st.vnodes = v; st.antes = null; st.ultima = null; atualiza(); } });
    vnodes.hidden = true;
    raiz.appendChild(el('div', { class: 'lblab-form' }, [
      LB.campo('Método', LB.escolha([['modulo', 'Módulo (hash % N)'], ['anel', 'Hash consistente (anel)'], ['rendezvous', 'Rendezvous (HRW)'], ['jump', 'Jump hash'], ['maglev', 'Maglev']], st.metodo, function (v) {
        st.metodo = v; st.antes = null; st.ultima = null; vnodes.hidden = v !== 'anel'; atualiza();
      })),
      vnodes
    ]));
    botaoMeio = LB.botao('Tirar srv-2', function () {
      var alvo = st.nomes.indexOf('srv-2') >= 0 ? 'srv-2' : st.nomes[0];
      troca(st.nomes.filter(function (s) { return s !== alvo; }), 1 / st.nomes.length);
    }, 'perigo');
    raiz.appendChild(el('div', { class: 'lblab-botoes' }, [
      LB.botao('Adicionar servidor', function () {
        if (st.nomes.length >= 12) return;
        troca(st.nomes.concat(['srv-' + (++st.seq)]), 1 / (st.nomes.length + 1));
      }),
      LB.botao('Tirar o último', function () {
        if (st.nomes.length <= 1) return;
        troca(st.nomes.slice(0, -1), 1 / st.nomes.length);
      }, 'sec'),
      botaoMeio
    ]));
    raiz.appendChild(palco);
    raiz.appendChild(el('div', { class: 'lblab-metricas' }, [mMov.raiz, mIdeal.raiz, mDesv.raiz]));
    raiz.appendChild(barras);
    raiz.appendChild(explica);
    raiz.appendChild(LB.nota('No jump hash, "tirar srv-2" do meio só dá para fazer renumerando os servidores seguintes, e aí a vantagem some. Teste os dois botões de remoção com ele.'));
    atualiza();
  };

  // ------------------------------------------------------------ smooth WRR
  LB.labs.wrr = function (raiz) {
    var entrada = el('input', { type: 'text', value: 'a=5, b=1, c=1', 'aria-label': 'Pesos' });
    var saida = el('div', { class: 'lblab-rolagem' });
    var seq = el('p', { class: 'lblab-nota' });

    function calcula() {
      var itens = entrada.value.split(/[,;]/).map(function (p) {
        var m = p.trim().match(/^([\w-]+)\s*=\s*(\d+)$/);
        return m ? { nome: m[1], peso: Math.min(50, Number(m[2])), cw: 0 } : null;
      }).filter(Boolean).filter(function (x) { return x.peso > 0; }).slice(0, 6);
      saida.textContent = '';
      if (!itens.length) { seq.textContent = 'Escreva como no exemplo: a=5, b=1, c=1.'; return; }
      var total = itens.reduce(function (a, x) { return a + x.peso; }, 0);
      var passos = Math.min(total, 24);
      var tab = el('table', { class: 'lblab-tabela' });
      tab.appendChild(el('tr', {}, [el('th', { text: 'passo' })].concat(itens.map(function (x) { return el('th', { text: x.nome + ' (antes)' }); }), [el('th', { text: 'escolhido' })])));
      var ordem = [];
      for (var p = 1; p <= passos; p++) {
        itens.forEach(function (x) { x.cw += x.peso; });
        var melhor = itens.reduce(function (a, x) { return x.cw > a.cw ? x : a; });
        var linha = [el('td', { text: String(p) })].concat(itens.map(function (x) { return el('td', { class: x === melhor ? 'destaque' : '', text: String(x.cw) }); }));
        melhor.cw -= total;
        ordem.push(melhor.nome);
        linha.push(el('td', { text: melhor.nome + ' (' + melhor.cw + ')' }));
        tab.appendChild(el('tr', {}, linha));
      }
      saida.appendChild(tab);
      var ingenua = [];
      itens.forEach(function (x) { for (var k = 0; k < x.peso; k++) ingenua.push(x.nome); });
      seq.innerHTML = 'Sequência suave: <code>' + ordem.join(' ') + '</code><br>Sequência ingênua, repetindo cada um pelo peso: <code>' + ingenua.slice(0, 24).join(' ') + '</code>';
    }
    entrada.addEventListener('input', calcula);
    raiz.appendChild(el('div', { class: 'lblab-form' }, [LB.campo('Servidores e pesos', entrada)]));
    raiz.appendChild(saida);
    raiz.appendChild(seq);
    raiz.appendChild(LB.nota('A cada passo todo mundo ganha o próprio peso, o maior é escolhido e perde o total dos pesos. Os números entre parênteses são o que sobra para o escolhido depois do desconto. Depois de "soma dos pesos" passos tudo volta a zero e a sequência se repete.'));
    calcula();
  };

  // ------------------------------------------------------------ bolas e caixas
  LB.labs.bolas = function (raiz) {
    var st = { n: 10000, semente: 3 };
    var saida = el('div', {});

    function roda() {
      var r = LB.rng(st.semente), n = st.n;
      var resultados = [1, 2, 3].map(function (d) {
        var caixas = new Uint32Array(n);
        for (var b = 0; b < n; b++) {
          var melhor = Math.floor(r() * n);
          for (var k = 1; k < d; k++) { var c = Math.floor(r() * n); if (caixas[c] < caixas[melhor]) melhor = c; }
          caixas[melhor]++;
        }
        var max = 0, hist = {};
        caixas.forEach(function (v) { if (v > max) max = v; hist[v] = (hist[v] || 0) + 1; });
        return { d: d, max: max, vazias: hist[0] || 0, hist: hist };
      });
      saida.textContent = '';
      var tab = el('table', { class: 'lblab-tabela' }, [el('tr', {}, [el('th', { text: 'estratégia' }), el('th', { text: 'caixa mais cheia' }), el('th', { text: 'caixas vazias' }), el('th', { text: 'teoria (ordem de grandeza)' })])]);
      var ln = Math.log(n), lnln = Math.log(ln);
      var teoria = [ln / lnln, lnln / Math.log(2), lnln / Math.log(3)];
      var nomes = ['sorteio simples', 'melhor de 2', 'melhor de 3'];
      resultados.forEach(function (res, i) {
        tab.appendChild(el('tr', {}, [el('td', { text: nomes[i] }), el('td', { class: i === 1 ? 'destaque' : '', text: String(res.max) }), el('td', { text: LB.pct(res.vazias / n, 1) }), el('td', { text: '≈ ' + LB.n(teoria[i], 1) })]));
      });
      saida.appendChild(el('div', { class: 'lblab-rolagem' }, [tab]));
      var bars = el('div', { class: 'lblab-barras' });
      var maxMax = resultados[0].max;
      for (var v = 0; v <= maxMax; v++) {
        var a = (resultados[0].hist[v] || 0) / n, b = (resultados[1].hist[v] || 0) / n;
        var linha = LB.barra(v + ' bola' + (v === 1 ? '' : 's'));
        linha.define(Math.max(a, b) * 2.2, LB.pct(a, 1) + ' / ' + LB.pct(b, 1));
        var tr = linha.raiz.querySelector('.trilho');
        tr.textContent = '';
        tr.appendChild(el('i', { style: 'width:' + Math.min(100, a * 220) + '%; height:50%' }));
        tr.appendChild(el('i', { class: 'b', style: 'width:' + Math.min(100, b * 220) + '%; top:50%; height:50%' }));
        bars.appendChild(linha.raiz);
      }
      saida.appendChild(el('p', { class: 'lblab-nota', html: 'Quantas caixas terminaram com cada número de bolas. <span style="color:var(--lb-tinta)">Petróleo</span>: sorteio simples. <span style="color:var(--lb-tinta-2)">Vermelhão</span>: melhor de 2.' }));
      saida.appendChild(bars);
    }

    raiz.appendChild(el('div', { class: 'lblab-form' }, [
      LB.campo('Bolas e caixas (n)', LB.escolha([['100', '100'], ['1000', '1.000'], ['10000', '10.000'], ['100000', '100.000'], ['1000000', '1.000.000']], String(st.n), function (v) { st.n = Number(v); roda(); })),
      el('div', { class: 'lblab-botoes' }, [LB.botao('Jogar de novo', function () { st.semente++; roda(); }, 'sec')])
    ]));
    raiz.appendChild(saida);
    raiz.appendChild(LB.nota('n bolas em n caixas. No sorteio simples cada bola cai numa caixa qualquer. No "melhor de 2" cada bola sorteia duas caixas e cai na mais vazia. A coluna da teoria é só o termo principal do resultado clássico (ln n / ln ln n contra ln ln n / ln d). Ele descreve como o máximo cresce quando n é enorme e fica abaixo do valor real nos tamanhos do quadro, principalmente no sorteio simples.'));
    roda();
  };

  // ------------------------------------------------------------ caminho do pacote
  LB.labs.camadas = function (raiz) {
    var CLI = '198.51.100.23', VIP = '203.0.113.10', LBIP = '10.0.0.2', BE = '10.0.1.7';
    var MODOS = {
      nat: {
        nome: 'L4 com NAT completo',
        passos: [
          ['cliente → balanceador', [['ip.src', CLI], ['ip.dst', VIP], ['tcp', '51514 → 443']], 'O cliente só conhece o VIP.'],
          ['balanceador → servidor', [['ip.src', LBIP, 1], ['ip.dst', BE, 1], ['tcp', '40112 → 8443', 1]], 'O balanceador troca origem e destino e guarda o par na tabela de conexões. O servidor vê o IP do balanceador, não o do cliente.'],
          ['servidor → balanceador', [['ip.src', BE], ['ip.dst', LBIP], ['tcp', '8443 → 40112']], 'A resposta volta para o balanceador, porque foi ele que abriu a conexão.'],
          ['balanceador → cliente', [['ip.src', VIP, 1], ['ip.dst', CLI, 1], ['tcp', '443 → 51514', 1]], 'O balanceador desfaz a tradução. Ida e volta passam por ele, então a banda de saída dele limita o serviço inteiro.']
        ]
      },
      dsr: {
        nome: 'L4 com DSR (retorno direto)',
        passos: [
          ['cliente → balanceador', [['ip.src', CLI], ['ip.dst', VIP], ['tcp', '51514 → 443']], 'Igual ao anterior.'],
          ['balanceador → servidor', [['eth.dst', 'MAC do servidor', 1], ['ip.src', CLI], ['ip.dst', VIP], ['tcp', '51514 → 443']], 'O balanceador só troca o MAC de destino. O pacote IP chega intacto, e o servidor tem o VIP configurado na loopback, sem responder ARP por ele.'],
          ['servidor → cliente', [['ip.src', VIP], ['ip.dst', CLI], ['tcp', '443 → 51514']], 'A resposta sai direto do servidor para o cliente, com o VIP como origem. O balanceador nem vê. Funciona porque, na web, a resposta costuma ser muito maior que o pedido.']
        ]
      },
      tunel: {
        nome: 'L4 com túnel (Maglev, Katran)',
        passos: [
          ['cliente → balanceador', [['ip.src', CLI], ['ip.dst', VIP], ['tcp', '51514 → 443']], 'O pacote chega por anycast e ECMP em qualquer uma das instâncias do balanceador.'],
          ['balanceador → servidor', [['ip(externo).src', LBIP, 1], ['ip(externo).dst', BE, 1], ['ip.src', CLI], ['ip.dst', VIP], ['tcp', '51514 → 443']], 'O pacote original vai inteiro dentro de outro: GRE no Maglev, IPIP ou GUE no Katran. Diferente do DSR com MAC, o servidor pode estar em outra rede. O destino sai do hash consistente da 5-tupla, então qualquer instância tende a escolher o mesmo servidor, mesmo que o ECMP mande o fluxo para outra.'],
          ['servidor → cliente', [['ip.src', VIP], ['ip.dst', CLI], ['tcp', '443 → 51514']], 'O servidor desembrulha e responde direto, como no DSR.']
        ]
      },
      l7: {
        nome: 'L7 (proxy reverso HTTP)',
        passos: [
          ['cliente → proxy', [['ip.src', CLI], ['ip.dst', VIP], ['tcp', '51514 → 443'], ['tls', 'SNI loja.exemplo.com'], ['http', 'GET /carrinho']], 'A conexão TCP e o TLS terminam no proxy. Ele lê a requisição inteira, e só então decide.'],
          ['proxy → servidor', [['ip.src', LBIP, 1], ['ip.dst', BE, 1], ['tcp', '40112 → 8080', 1], ['http', 'GET /carrinho'], ['X-Forwarded-For', CLI, 1], ['X-Forwarded-Proto', 'https', 1]], 'É uma segunda conexão, que pode até estar aberta antes (pool de keep-alive). O IP do cliente só chega ao servidor no cabeçalho, ou no PROXY protocol.'],
          ['servidor → proxy', [['ip.src', BE], ['ip.dst', LBIP], ['http', '200 OK']], 'O proxy pode comprimir, guardar em cache ou tentar de novo em outro servidor se a resposta for 503.'],
          ['proxy → cliente', [['ip.src', VIP], ['ip.dst', CLI], ['tls', 'cifrado de novo'], ['http', '200 OK']], 'Duas conexões, dois handshakes, dois buffers. É o preço de poder rotear por URL, cabeçalho ou cookie.']
        ]
      }
    };
    var st = { modo: 'nat', passo: 0 };
    var caixa = el('div', { class: 'lblab-pacotes' });
    var texto = el('p', { class: 'lblab-nota' });
    var ant = LB.botao('Anterior', function () { if (st.passo > 0) { st.passo--; desenha(); } }, 'sec');
    var prox = LB.botao('Próximo salto', function () { if (st.passo < MODOS[st.modo].passos.length - 1) { st.passo++; desenha(); } });

    function desenha() {
      var m = MODOS[st.modo];
      caixa.textContent = '';
      m.passos.forEach(function (p, i) {
        if (i > st.passo) return;
        var linhas = [el('span', { class: 't', text: (i + 1) + '. ' + p[0] })];
        p[1].forEach(function (c) {
          linhas.push(el('div', {}, [c[0] + ' ', el('span', { class: c[2] ? 'mudou' : '', text: c[1] })]));
        });
        caixa.appendChild(el('div', { class: 'lblab-pacote' + (i === st.passo ? ' b' : '') }, linhas));
      });
      texto.textContent = m.passos[st.passo][2];
      ant.disabled = st.passo === 0;
      prox.disabled = st.passo === m.passos.length - 1;
    }

    raiz.appendChild(LB.abas(Object.keys(MODOS).map(function (k) { return [k, MODOS[k].nome]; }), st.modo, function (v) { st.modo = v; st.passo = 0; desenha(); }));
    raiz.appendChild(el('div', { class: 'lblab-botoes' }, [ant, prox]));
    raiz.appendChild(caixa);
    raiz.appendChild(texto);
    raiz.appendChild(LB.nota('Em vermelhão, o que o balanceador mudou naquele salto. Cliente ' + CLI + ', VIP ' + VIP + ', balanceador ' + LBIP + ', servidor ' + BE + '.'));
    desenha();
  };

  // ------------------------------------------------------------ HTTP/2 e conexões longas
  LB.labs.h2 = function (raiz) {
    var CLIENTES = [['pedido-api', 0.55], ['checkout', 0.3], ['relatorios', 0.15]];
    var st = { modo: 'l4', servidores: 3, conexoes: [0, 1, 2], rr: 3 };
    var barras = el('div', { class: 'lblab-barras' });
    var texto = el('p', { class: 'lblab-nota' });

    function desenha() {
      var carga = new Array(st.servidores).fill(0);
      if (st.modo === 'l4') CLIENTES.forEach(function (c, i) { carga[st.conexoes[i]] += c[1]; });
      else for (var s = 0; s < st.servidores; s++) carga[s] = 1 / st.servidores;
      barras.textContent = '';
      var max = 0;
      carga.forEach(function (v, s) {
        max = Math.max(max, v);
        var b = LB.barra('servidor ' + (s + 1));
        b.define(v, LB.pct(v), v > 1.5 / st.servidores ? 'b' : '');
        barras.appendChild(b.raiz);
      });
      if (st.modo === 'l4') {
        var parados = carga.filter(function (v) { return v === 0; }).length;
        texto.innerHTML = 'Cada cliente abriu <strong>uma</strong> conexão HTTP/2 e manda tudo por ela. O balanceador L4 escolheu o servidor quando a conexão abriu, e cada requisição nova é só mais um stream dentro dela, que ele não vê. ' + (parados ? parados + ' servidor(es) sem nada, mesmo com o serviço escalado.' : 'O servidor mais carregado leva ' + LB.pct(max) + ' do tráfego.');
      } else {
        texto.innerHTML = 'O proxy L7 termina o HTTP/2 do cliente e distribui cada stream, ou seja, cada requisição. A carga fica igual entre os ' + st.servidores + ' servidores, e um servidor novo começa a receber na hora.';
      }
    }

    raiz.appendChild(LB.abas([['l4', 'Balanceador L4 (por conexão)'], ['l7', 'Proxy L7 (por requisição)']], st.modo, function (v) { st.modo = v; desenha(); }));
    raiz.appendChild(el('div', { class: 'lblab-botoes' }, [
      LB.botao('Escalar: +1 servidor', function () { if (st.servidores < 8) { st.servidores++; desenha(); } }),
      LB.botao('Clientes reconectam', function () {
        st.conexoes = CLIENTES.map(function () { return st.rr++ % st.servidores; });
        desenha();
      }, 'sec'),
      LB.botao('Voltar a 3 servidores', function () { st.servidores = 3; st.conexoes = [0, 1, 2]; st.rr = 3; desenha(); }, 'sec')
    ]));
    raiz.appendChild(barras);
    raiz.appendChild(texto);
    raiz.appendChild(LB.nota('Três clientes: ' + CLIENTES.map(function (c) { return '<code>' + c[0] + '</code> manda ' + LB.pct(c[1]); }).join(', ') + ' das requisições.'));
    desenha();
  };

  // ------------------------------------------------------------ portas efêmeras
  LB.labs.portas = function (raiz) {
    var st = { ips: 1, backends: 4, ini: 32768, fim: 60999, reqs: 1 };
    var mPorBe = LB.metrica('conexões novas/s por servidor'), mTotal = LB.metrica('conexões novas/s no total'),
      mReq = LB.metrica('requisições/s possíveis'), mAbertas = LB.metrica('abertas ao mesmo tempo por servidor');
    var texto = el('p', { class: 'lblab-nota' });

    function calcula() {
      var portas = Math.max(0, st.fim - st.ini + 1);
      var porSeg = portas / 60;
      mPorBe.define(LB.n(porSeg * st.ips) + '/s');
      mTotal.define(LB.n(porSeg * st.ips * st.backends) + '/s');
      mReq.define(LB.n(porSeg * st.ips * st.backends * st.reqs) + '/s', st.reqs === 1 ? 'aviso' : 'ok');
      mAbertas.define(LB.n(portas * st.ips));
      texto.innerHTML = 'Toda conexão do proxy para um servidor é identificada pela 4-tupla (IP do proxy, porta do proxy, IP do servidor, porta do servidor). Fixando três desses, sobra a porta de origem: ' + LB.n(portas) + ' valores. Quem fecha a conexão primeiro deixa o par em TIME_WAIT por 60 segundos no Linux, então cada combinação de IP de origem e destino aguenta ' + LB.n(porSeg) + ' conexões novas por segundo. Com keep-alive, cada conexão carrega ' + st.reqs + ' requisição(ões) e a conta muda de escala.';
    }

    raiz.appendChild(el('div', { class: 'lblab-form' }, [
      LB.faixa({ rotulo: 'IPs de origem no proxy', min: 1, max: 8, valor: st.ips, mostra: String, aoMudar: function (v) { st.ips = v; calcula(); } }),
      LB.faixa({ rotulo: 'Servidores (IP:porta)', min: 1, max: 50, valor: st.backends, mostra: String, aoMudar: function (v) { st.backends = v; calcula(); } }),
      LB.faixa({ rotulo: 'Requisições por conexão (keep-alive)', min: 1, max: 1000, valor: st.reqs, mostra: String, aoMudar: function (v) { st.reqs = v; calcula(); } })
    ]));
    var ini = el('input', { type: 'number', value: st.ini, min: 1024, max: 65535, 'aria-label': 'Primeira porta' });
    var fim = el('input', { type: 'number', value: st.fim, min: 1024, max: 65535, 'aria-label': 'Última porta' });
    [ini, fim].forEach(function (x) { x.addEventListener('input', function () { st.ini = Number(ini.value) || 0; st.fim = Number(fim.value) || 0; calcula(); }); });
    raiz.appendChild(el('div', { class: 'lblab-form' }, [
      LB.campo('net.ipv4.ip_local_port_range (de)', ini, 'curto'),
      LB.campo('até', fim, 'curto')
    ]));
    raiz.appendChild(el('div', { class: 'lblab-metricas' }, [mPorBe.raiz, mTotal.raiz, mReq.raiz, mAbertas.raiz]));
    raiz.appendChild(texto);
    calcula();
  };

  // ------------------------------------------------------------ limite de uma máquina
  LB.labs.limite = function (raiz) {
    var st = { ram: 256, memConn: 10, banda: 100, taxa: 1, fds: 1048576 };
    var mMem = LB.metrica('pela memória'), mBanda = LB.metrica('pela banda'), mFd = LB.metrica('fs.nr_open do kernel (o systemd sobe)'), mFim = LB.metrica('o gargalo, entre memória e banda');
    var texto = el('p', { class: 'lblab-nota' });

    function calcula() {
      var porMem = st.ram * 1024 * 1024 / st.memConn;
      var porBanda = st.banda * 1e9 / 8 / (st.taxa * 1024);
      var lista = [['memória', porMem], ['banda', porBanda]];
      lista.sort(function (a, b) { return a[1] - b[1]; });
      mMem.define(LB.n(porMem)); mBanda.define(LB.n(porBanda)); mFd.define(LB.n(st.fds));
      mFim.define(lista[0][0] + ': ' + LB.n(lista[0][1]), 'aviso');
      texto.innerHTML = 'É conta de guardanapo, não benchmark. Ela não inclui CPU do TLS, pacotes por segundo na placa de rede, tabela de conntrack, nem o tempo de abrir conexão nova. Mas mostra por que o C10K deixou de ser problema de software: com ' + st.ram + ' GiB e ' + st.memConn + ' KiB por conexão ociosa, cabem ' + LB.n(porMem) + ' conexões só pela memória.';
    }

    raiz.appendChild(el('div', { class: 'lblab-form' }, [
      LB.faixa({ rotulo: 'RAM da máquina', min: 4, max: 2048, passo: 4, valor: st.ram, mostra: function (v) { return v + ' GiB'; }, aoMudar: function (v) { st.ram = v; calcula(); } }),
      LB.faixa({ rotulo: 'Memória por conexão (kernel + programa)', min: 2, max: 256, valor: st.memConn, mostra: function (v) { return v + ' KiB'; }, aoMudar: function (v) { st.memConn = v; calcula(); } }),
      LB.faixa({ rotulo: 'Banda da placa', min: 1, max: 400, valor: st.banda, mostra: function (v) { return v + ' Gbit/s'; }, aoMudar: function (v) { st.banda = v; calcula(); } }),
      LB.faixa({ rotulo: 'Tráfego médio por conexão', min: 0.1, max: 512, passo: 0.1, valor: st.taxa, mostra: function (v) { return LB.n(v, 1) + ' KiB/s'; }, aoMudar: function (v) { st.taxa = v; calcula(); } })
    ]));
    raiz.appendChild(el('div', { class: 'lblab-metricas' }, [mMem.raiz, mBanda.raiz, mFd.raiz, mFim.raiz]));
    raiz.appendChild(texto);
    calcula();
  };
})();
