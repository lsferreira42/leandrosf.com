/* Simulador de balanceamento. O mesmo motor aparece várias vezes no post,
   cada vez com mais controle ligado (data-nivel no shortcode): começa com um
   servidor e round robin e termina com tudo junto.

   Modelo: requisições chegam num processo de Poisson. Cada servidor atende
   `cap` requisições ao mesmo tempo, com tempo de serviço aleatório em volta
   de `svc / vel`; o que não cabe espera numa fila de até FILA_MAX, e depois
   disso é recusado com 503. Servidor desligado não responde: a requisição
   fica pendurada até o timeout. O tempo de resposta medido é o que a
   requisição passa no servidor (fila + processamento), mais o timeout das
   tentativas que falharam. */
(function () {
  'use strict';
  var LB = window.LB, el = LB.el, svg = LB.svg;

  var FILA_MAX = 24;
  var TIMEOUT = 1500;       // ms sem resposta até o balanceador desistir
  var VOO = 260;            // ms de animação entre balanceador e servidor
  var CHEGADA = 300;        // ms de animação do cliente até o balanceador

  var ALGOS = {
    rr: { nome: 'Round robin', curto: 'round robin', desc: 'Cada requisição vai para o próximo servidor da lista, sem olhar carga.' },
    random: { nome: 'Aleatório', curto: 'aleatório', desc: 'Sorteia um servidor por requisição. Sem estado, e na média sai igual ao round robin.' },
    leastconn: { nome: 'Least connections', curto: 'least conn', desc: 'Manda para o servidor com menos conexões abertas por este balanceador.' },
    wrr: { nome: 'Weighted round robin', curto: 'weighted rr', desc: 'Round robin proporcional ao peso, no algoritmo "smooth" do nginx, que intercala os servidores em vez de mandar rajadas.' },
    iphash: { nome: 'Hash do IP (módulo)', curto: 'ip hash', desc: 'hash(IP) % N. O mesmo cliente cai sempre no mesmo servidor, até N mudar.' },
    chash: { nome: 'Hash consistente (anel)', curto: 'hash anel', desc: 'Anel com 100 pontos virtuais por servidor. Mudar N só move as chaves vizinhas do servidor que entrou ou saiu.' },
    p2c: { nome: 'Power of two choices', curto: 'p2c', desc: 'Sorteia dois servidores e manda para o menos carregado dos dois.' },
    ewma: { nome: 'Peak EWMA', curto: 'peak ewma', desc: 'Pontua cada servidor pela latência média recente (que sobe na hora com um pico) vezes as conexões abertas, e escolhe o menor.' }
  };

  var NIVEIS = {
    intro: {
      n: 1, nMin: 1, nMax: 5, algos: ['rr'], cap: 2, svc: 800, rps: 5,
      controles: ['n', 'rps']
    },
    algoritmos: {
      n: 4, algos: ['rr', 'random', 'leastconn'], cap: 3, svc: 1000, rps: 8, vel: [1, 1, 1, 0.35],
      controles: ['algo', 'rps', 'lento']
    },
    pesos: {
      n: 3, algos: ['rr', 'wrr', 'leastconn'], capLista: [6, 2, 2], svc: 1000, rps: 7, pesos: [3, 1, 1],
      controles: ['algo', 'rps', 'pesos']
    },
    saude: {
      n: 4, algos: ['rr', 'leastconn'], cap: 3, svc: 1000, rps: 7,
      controles: ['algo', 'rps', 'hc', 'derrubar'], hc: false
    },
    hash: {
      n: 4, nMin: 2, nMax: 7, algos: ['rr', 'iphash', 'chash'], cap: 3, svc: 1000, rps: 8, cache: true,
      controles: ['algo', 'rps', 'n']
    },
    p2c: {
      n: 6, algos: ['leastconn', 'random', 'p2c'], cap: 3, svc: 1000, rps: 13, lbs: 3, atraso: 1000,
      controles: ['algo', 'rps', 'lbs', 'atraso']
    },
    final: {
      n: 5, nMin: 1, nMax: 8, algos: ['rr', 'random', 'leastconn', 'wrr', 'p2c', 'ewma', 'iphash', 'chash'],
      cap: 3, svc: 1000, rps: 10, lbs: 1, atraso: 500, hc: true, cache: false,
      controles: ['algo', 'rps', 'n', 'lbs', 'atraso', 'hc', 'retry', 'ejecao', 'cache', 'velocidade', 'derrubar', 'pesos', 'lento']
    }
  };

  LB.labs.simulador = function (raiz, dados) {
    var cfg = NIVEIS[dados.nivel] || NIVEIS.intro;
    var tem = function (c) { return cfg.controles.indexOf(c) >= 0; };
    var sorteio = LB.rng(1234 + (dados.nivel || '').length * 97);

    var st = {
      t: 0, algo: cfg.algos[0], rps: cfg.rps, vel: 1,
      hc: !!cfg.hc, hcIntervalo: 1000, hcFall: 3, hcRise: 2, proxHC: 0,
      retry: false, ejecao: false, cache: !!cfg.cache,
      nLbs: cfg.lbs || 1, atraso: cfg.atraso || 0,
      servidores: [], reqs: [], proxChegada: 0, seq: 0,
      lats: [], fim: [], hitsRec: [], rrIdx: 0, anel: null, anelChave: '',
      lbs: [], mudanca: null, contador: 0
    };

    var clientes = [];
    for (var c = 0; c < 48; c++) {
      clientes.push({ ip: (c % 2 ? '198.51.100.' : '203.0.113.') + (11 + c * 5 % 230) });
    }

    function novoServidor(i) {
      var cap = cfg.capLista ? cfg.capLista[i] || cfg.cap || 3 : cfg.cap;
      return {
        id: i, nome: 'srv-' + (i + 1), cap: cap,
        vel: cfg.vel ? (cfg.vel[i] || 1) : 1,
        peso: cfg.pesos ? (cfg.pesos[i] || 1) : 1, cw: 0,
        vivo: true, marcado: true, falhas: 0, sucessos: 0,
        servico: [], fila: [], conexoes: 0,
        recebidas: 0, ok: 0, erros: 0, consecErros: 0, ejetadoAte: 0,
        ewma: cfg.svc, cacheMap: new Map(), hits: 0, misses: 0
      };
    }

    for (var i = 0; i < cfg.n; i++) st.servidores.push(novoServidor(i));

    function montaLbs() {
      st.lbs = [];
      for (var k = 0; k < st.nLbs; k++) st.lbs.push({ snap: {}, desde: {}, prox: k * st.atraso / st.nLbs });
    }
    montaLbs();

    // ------------------------------------------------------------ algoritmos

    function candidatos(excluir) {
      return st.servidores.filter(function (s) {
        return s.marcado && s.ejetadoAte <= st.t && s !== excluir;
      });
    }

    // Sem atraso, o balanceador vê as conexões abertas na hora. Com atraso,
    // ele decide pelo último relatório de carga que recebeu dos servidores
    // (o "quadro de avisos" do artigo de Mitzenmacher de 2000).
    function visao(lb, s) {
      if (!st.atraso) return s.conexoes;
      return lb.snap[s.id] || 0;
    }

    function anel(lista) {
      var chave = lista.map(function (s) { return s.id; }).join(',');
      if (chave === st.anelChave) return st.anel;
      var pontos = [];
      lista.forEach(function (s) {
        for (var v = 0; v < 100; v++) pontos.push({ h: LB.fnv(s.nome + '#' + v), s: s });
      });
      pontos.sort(function (a, b) { return a.h - b.h; });
      st.anel = pontos; st.anelChave = chave;
      return pontos;
    }

    function noAnel(lista, chave) {
      var pts = anel(lista);
      var h = LB.fnv(chave);
      var lo = 0, hi = pts.length;
      while (lo < hi) { var m = (lo + hi) >> 1; if (pts[m].h < h) lo = m + 1; else hi = m; }
      return pts[lo % pts.length].s;
    }

    function escolhe(lista, req, lb) {
      if (!lista.length) return null;
      var a = st.algo;
      if (a === 'rr') {
        // anda na lista completa e pula quem está fora de rotação
        for (var k = 0; k < st.servidores.length; k++) {
          var s = st.servidores[st.rrIdx % st.servidores.length];
          st.rrIdx = (st.rrIdx + 1) % st.servidores.length;
          if (lista.indexOf(s) >= 0) return s;
        }
        return lista[0];
      }
      if (a === 'random') return lista[Math.floor(sorteio() * lista.length)];
      if (a === 'leastconn') {
        var menor = Infinity, empate = [];
        lista.forEach(function (s) {
          var v = visao(lb, s) / s.peso;
          if (v < menor) { menor = v; empate = [s]; } else if (v === menor) empate.push(s);
        });
        return empate[Math.floor(sorteio() * empate.length)];
      }
      if (a === 'wrr') {
        var total = 0, melhor = null;
        lista.forEach(function (s) {
          s.cw += s.peso; total += s.peso;
          if (!melhor || s.cw > melhor.cw) melhor = s;
        });
        melhor.cw -= total;
        return melhor;
      }
      if (a === 'p2c') {
        if (lista.length === 1) return lista[0];
        var x = Math.floor(sorteio() * lista.length);
        var y = Math.floor(sorteio() * (lista.length - 1));
        if (y >= x) y++;
        var sx = lista[x], sy = lista[y];
        var vx = visao(lb, sx) / sx.peso, vy = visao(lb, sy) / sy.peso;
        return vx === vy ? (sorteio() < 0.5 ? sx : sy) : (vx < vy ? sx : sy);
      }
      if (a === 'ewma') {
        var best = null, bv = Infinity;
        lista.forEach(function (s) {
          var v = s.ewma * (s.conexoes + 1) / s.peso;
          if (v < bv) { bv = v; best = s; }
        });
        return best;
      }
      var chave = clientes[req.cli].ip;
      if (a === 'iphash') return lista[LB.fnv(chave) % lista.length];
      return noAnel(lista, chave);
    }

    // Quantos clientes mudam de servidor entre duas listas, nos algoritmos
    // de hash. É o número que importa para cache e sessão.
    function mapa(lista) {
      if (!lista.length) return [];
      return clientes.map(function (cl) {
        if (st.algo === 'iphash') return lista[LB.fnv(cl.ip) % lista.length].id;
        return noAnel(lista, cl.ip).id;
      });
    }

    function registraMudanca(antes) {
      if (st.algo !== 'iphash' && st.algo !== 'chash') { st.mudanca = null; return; }
      var depois = mapa(candidatos());
      if (!antes.length || !depois.length) return;
      var mudou = 0;
      for (var k = 0; k < antes.length; k++) if (antes[k] !== depois[k]) mudou++;
      st.mudanca = mudou / antes.length;
    }

    // ------------------------------------------------------------ simulação

    function amostraServico(s, req) {
      var base = cfg.svc / s.vel;
      if (st.cache) {
        var chave = clientes[req.cli].ip;
        if (s.cacheMap.has(chave)) {
          s.cacheMap.delete(chave); s.cacheMap.set(chave, st.t);
          s.hits++; req.hit = true; st.hitsRec.push(1);
          base *= 0.3;
        } else {
          s.cacheMap.set(chave, st.t);
          if (s.cacheMap.size > 14) s.cacheMap.delete(s.cacheMap.keys().next().value);
          s.misses++; req.hit = false; st.hitsRec.push(0);
          base *= 1.5;
        }
      }
      // 90% perto da média, 10% bem mais lentas: a cauda que aparece no p99
      var f = sorteio() < 0.9 ? 0.55 + sorteio() * 0.8 : 1.4 + sorteio() * 1.0;
      return base * f;
    }

    function novaReq() {
      var cli = Math.floor(sorteio() * clientes.length);
      var lbi = Math.floor(sorteio() * st.lbs.length);
      var req = {
        id: ++st.seq, cli: cli, lb: lbi, fase: 'chega', t0: st.t, tf: st.t + CHEGADA,
        y0: 20 + sorteio() * (altura() - 40), tentativa: 1, gasto: 0, excluir: null
      };
      st.reqs.push(req);
    }

    function roteia(req) {
      var lb = st.lbs[req.lb];
      var lista = candidatos(req.excluir);
      if (!lista.length && req.excluir) lista = candidatos();
      var s = escolhe(lista, req, lb);
      if (!s) { termina(req, null, 'sem-backend'); return; }
      req.srv = s; req.fase = 'ida'; req.t0f = st.t; req.tf = st.t + VOO;
      s.conexoes++; s.recebidas++;
      if (st.nLbs > 1 && st.atraso) lb.desde[s.id] = (lb.desde[s.id] || 0) + 1;
    }

    function chegaNoServidor(req) {
      var s = req.srv;
      req.chegou = st.t;
      if (!s.vivo) { req.fase = 'pendurada'; req.tf = st.t + TIMEOUT; return; }
      if (s.servico.length < s.cap) inicia(s, req);
      else if (s.fila.length < FILA_MAX) { req.fase = 'fila'; s.fila.push(req); }
      else termina(req, s, '503');
    }

    function inicia(s, req) {
      req.fase = 'servico'; req.tf = st.t + amostraServico(s, req);
      s.servico.push(req);
    }

    function liberaVaga(s) {
      while (s.servico.length < s.cap && s.fila.length) inicia(s, s.fila.shift());
    }

    function termina(req, s, erro) {
      if (s) {
        s.conexoes = Math.max(0, s.conexoes - 1);
        req.gasto += st.t - (req.chegou || st.t);
      }
      if (erro) {
        if (s) {
          s.erros++; s.consecErros++;
          if (st.ejecao && s.consecErros >= 3) { s.ejetadoAte = st.t + 6000; s.consecErros = 0; }
        }
        if (st.retry && req.tentativa === 1 && erro !== 'sem-backend') {
          req.tentativa = 2; req.excluir = s;
          req.fase = 'volta'; req.erro = 'retry'; req.t0f = st.t; req.tf = st.t + VOO; req.de = s;
          return;
        }
        req.erro = erro;
      } else {
        s.ok++; s.consecErros = 0;
        var lat = st.t - req.chegou;
        s.ewma = lat > s.ewma ? lat : s.ewma + 0.3 * (lat - s.ewma);
      }
      req.fase = 'volta'; req.t0f = st.t; req.tf = st.t + VOO; req.de = s;
    }

    function fecha(req) {
      req.fase = 'fim';
      st.fim.push({ t: st.t, erro: !!req.erro, lat: req.gasto });
      if (!req.erro) st.lats.push(req.gasto);
      if (st.lats.length > 400) st.lats.splice(0, st.lats.length - 400);
    }

    function checagens() {
      if (!st.hc) {
        st.servidores.forEach(function (s) { s.marcado = true; s.falhas = 0; });
        return;
      }
      if (st.t < st.proxHC) return;
      st.proxHC = st.t + st.hcIntervalo;
      st.servidores.forEach(function (s) {
        if (s.vivo) {
          s.falhas = 0; s.sucessos++;
          if (!s.marcado && s.sucessos >= st.hcRise) s.marcado = true;
        } else {
          s.sucessos = 0; s.falhas++;
          if (s.marcado && s.falhas >= st.hcFall) s.marcado = false;
        }
      });
    }

    function atualizaSnapshots() {
      if (!st.atraso) return;
      st.lbs.forEach(function (lb) {
        if (st.t < lb.prox) return;
        lb.prox = st.t + st.atraso;
        st.servidores.forEach(function (s) { lb.snap[s.id] = s.conexoes; });
        lb.desde = {};
      });
    }

    function passo(dt) {
      st.t += dt;
      checagens();
      atualizaSnapshots();
      while (st.proxChegada <= st.t) {
        if (st.proxChegada > 0) novaReq();
        st.proxChegada = (st.proxChegada || st.t) + (-Math.log(1 - sorteio()) * 1000 / st.rps);
      }
      for (var k = 0; k < st.reqs.length; k++) {
        var r = st.reqs[k];
        if (r.fase === 'fila') {
          if (!r.srv.vivo && st.t >= r.chegou + TIMEOUT) {
            r.srv.fila.splice(r.srv.fila.indexOf(r), 1);
            termina(r, r.srv, 'timeout');
          }
          continue;
        }
        if (st.t < r.tf) continue;
        if (r.fase === 'chega') roteia(r);
        else if (r.fase === 'ida') chegaNoServidor(r);
        else if (r.fase === 'servico') {
          var s = r.srv;
          s.servico.splice(s.servico.indexOf(r), 1);
          if (s.vivo) termina(r, s, null);
          else { r.fase = 'pendurada'; r.tf = r.chegou + TIMEOUT; continue; }
          liberaVaga(s);
        } else if (r.fase === 'pendurada') termina(r, r.srv, 'timeout');
        else if (r.fase === 'volta') {
          if (r.erro === 'retry') { r.erro = null; r.fase = 'chega'; r.tf = st.t; roteia(r); }
          else fecha(r);
        }
      }
      st.reqs = st.reqs.filter(function (r) { return r.fase !== 'fim'; });
      st.servidores.forEach(function (s) { if (s.vivo) liberaVaga(s); });
    }

    // ------------------------------------------------------------ desenho

    function altura() { return Math.max(250, st.servidores.length * 62 + 26); }

    var palco = svg('svg', { class: 'lblab-palco', role: 'img', 'aria-label': 'Animação de requisições passando pelo balanceador até os servidores' });
    var gFios = svg('g'), gLbs = svg('g'), gSrv = svg('g'), gReq = svg('g');
    palco.appendChild(gFios); palco.appendChild(gLbs); palco.appendChild(gSrv); palco.appendChild(gReq);
    // Em tela estreita o palco encolhe na horizontal para o texto não ficar
    // minúsculo: menos espaço para os clientes e para os fios.
    var estreito = (raiz.clientWidth || 700) < 560;
    var W = estreito ? 430 : 640;
    var LBX = estreito ? 34 : 104, LBW = estreito ? 96 : 110, LBC = LBX + LBW / 2, LBD = LBX + LBW;
    var CX = estreito ? 174 : 300, CW = W - CX - 8, CH = 52, CLI = estreito ? 6 : 14;
    var visuais = {};

    function yServ(i) { return 13 + i * 62; }
    function yLb(k) {
      var h = altura(), n = st.lbs.length;
      if (n === 1) return h / 2;
      var passo = Math.min(56, (h - 60) / (n - 1));
      return h / 2 - passo * (n - 1) / 2 + passo * k;
    }

    function desenhaEstrutura() {
      var h = altura();
      palco.setAttribute('viewBox', '0 0 ' + W + ' ' + h);
      gFios.textContent = ''; gLbs.textContent = ''; gSrv.textContent = '';
      visuais = { srv: [], lbs: [], fios: [] };
      st.lbs.forEach(function (lb, k) {
        var y = yLb(k), alto = st.lbs.length > 1 ? 40 : 66;
        st.servidores.forEach(function (s, i) {
          var f = svg('path', { class: 'fio', d: 'M' + LBD + ',' + y + ' C' + (LBD + CX) / 2 + ',' + y + ' ' + (LBD + CX) / 2 + ',' + (yServ(i) + CH / 2) + ' ' + CX + ',' + (yServ(i) + CH / 2) });
          gFios.appendChild(f);
          visuais.fios.push({ el: f, s: s });
        });
        var g = svg('g');
        g.appendChild(svg('rect', { class: 'cartao lb', x: LBX, y: y - alto / 2, width: LBW, height: alto, rx: 8 }));
        g.appendChild(svg('text', { x: LBC, y: y - (alto > 50 ? 10 : 2), 'text-anchor': 'middle', 'font-size': estreito ? 13.5 : 15, 'font-weight': 700, text: st.lbs.length > 1 ? 'LB ' + (k + 1) : 'balanceador' }));
        var sub = svg('text', { class: 'fraco', x: LBC, y: y + (alto > 50 ? 9 : 13), 'text-anchor': 'middle', 'font-size': 11.5, text: ALGOS[st.algo].curto });
        g.appendChild(sub);
        var cnt = alto > 50 ? svg('text', { class: 'fraco mono', x: LBC, y: y + 25, 'text-anchor': 'middle', 'font-size': 11, text: '' }) : null;
        if (cnt) g.appendChild(cnt);
        gLbs.appendChild(g);
        visuais.lbs.push({ sub: sub, cnt: cnt });
      });
      st.servidores.forEach(function (s, i) {
        var y = yServ(i);
        var g = svg('g', { class: tem('derrubar') ? 'clicavel' : '' });
        var r = svg('rect', { class: 'cartao', x: CX, y: y, width: CW, height: CH, rx: 7 });
        g.appendChild(r);
        g.appendChild(svg('text', { x: CX + 10, y: y + 19, 'font-size': 13.5, 'font-weight': 700, text: s.nome }));
        var info = svg('text', { class: 'fraco', x: CX + CW - 10, y: y + 19, 'text-anchor': 'end', 'font-size': 11.5, text: '' });
        g.appendChild(info);
        var slots = [];
        for (var k = 0; k < s.cap; k++) {
          var q = svg('rect', { class: 'slot', x: CX + 10 + k * 15, y: y + 29, width: 11, height: 13, rx: 2 });
          g.appendChild(q); slots.push(q);
        }
        var xf = CX + 18 + s.cap * 15;
        var filaG = svg('g');
        g.appendChild(filaG);
        var filaTxt = svg('text', { class: 'fraco mono', x: CX + CW - 10, y: y + 41, 'text-anchor': 'end', 'font-size': 11, text: '' });
        g.appendChild(filaTxt);
        if (tem('derrubar')) {
          g.setAttribute('tabindex', '0');
          g.setAttribute('role', 'button');
          g.setAttribute('aria-label', 'Ligar ou desligar ' + s.nome);
          var alterna = function () { s.vivo = !s.vivo; atualizaListas(); };
          g.addEventListener('click', alterna);
          g.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); alterna(); } });
        }
        gSrv.appendChild(g);
        visuais.srv.push({ r: r, info: info, slots: slots, filaG: filaG, filaX: xf, y: y, filaTxt: filaTxt, nFila: -1 });
      });
    }

    var pool = [];
    function bolinha(i) {
      if (!pool[i]) { pool[i] = svg('circle', { r: 5 }); gReq.appendChild(pool[i]); }
      return pool[i];
    }

    function suave(x) { return x < 0 ? 0 : x > 1 ? 1 : x * x * (3 - 2 * x); }

    function desenha() {
      var n = 0;
      st.reqs.forEach(function (r) {
        var x, y, cls = 'req';
        var yl = yLb(r.lb);
        if (r.fase === 'chega') {
          var p = suave(1 - (r.tf - st.t) / CHEGADA);
          x = CLI + (LBX - CLI) * p; y = r.y0 + (yl - r.y0) * p;
        } else if (r.fase === 'ida' || r.fase === 'volta') {
          var i = st.servidores.indexOf(r.fase === 'ida' ? r.srv : (r.de || r.srv));
          if (i < 0) return;
          var ys = yServ(i) + CH / 2;
          var q = suave(1 - (r.tf - st.t) / VOO);
          if (r.fase === 'volta') { q = 1 - q; cls = r.erro ? 'req erro' : 'req volta'; }
          x = LBD + (CX - LBD) * q; y = yl + (ys - yl) * q;
        } else if (r.fase === 'pendurada') {
          var j = st.servidores.indexOf(r.srv);
          x = CX - 8 + Math.sin(st.t / 90 + r.id) * 2; y = yServ(j) + CH / 2; cls = 'req erro';
        } else return;
        var b = bolinha(n++);
        b.setAttribute('cx', x.toFixed(1)); b.setAttribute('cy', y.toFixed(1));
        b.setAttribute('class', cls);
        b.style.display = '';
      });
      for (var k = n; k < pool.length; k++) pool[k].style.display = 'none';

      st.servidores.forEach(function (s, i) {
        var v = visuais.srv[i];
        if (!v) return;
        v.slots.forEach(function (q, k) { q.setAttribute('class', k < s.servico.length ? 'slot cheio' : 'slot'); });
        var nf = s.fila.length;
        if (nf !== v.nFila) {
          v.nFila = nf;
          v.filaG.textContent = '';
          var cabe = Math.max(0, Math.floor((CX + CW - 64 - v.filaX) / 9));
          for (var k = 0; k < Math.min(nf, cabe); k++) {
            v.filaG.appendChild(svg('circle', { class: 'fila', cx: v.filaX + k * 9, cy: v.y + 35.5, r: 3.6 }));
          }
          v.filaTxt.textContent = nf ? 'fila ' + nf : '';
        }
        var classe = 'cartao';
        var estado;
        if (!s.vivo) { classe += ' fora'; estado = s.marcado ? 'desligado, ainda em rotação' : 'desligado, fora de rotação'; }
        else if (!s.marcado) { classe += ' drenando'; estado = 'voltando (health check)'; }
        else if (s.ejetadoAte > st.t) { classe += ' drenando'; estado = 'ejetado por erros'; }
        else {
          if (nf >= FILA_MAX * 0.75) classe += ' saturado';
          else if (nf > s.cap) classe += ' quente';
          var partes = [];
          if (s.vel !== 1) partes.push(s.vel < 1 ? 'lento' : s.vel + 'x');
          if (tem('pesos') && (st.algo === 'wrr' || s.peso !== 1)) partes.push('peso ' + s.peso);
          if (st.cache && s.hits + s.misses) partes.push('cache ' + LB.pct(s.hits / (s.hits + s.misses)));
          partes.push(LB.n(s.recebidas) + ' req');
          if (estreito && partes.length > 2) partes = partes.slice(0, 2);
          estado = partes.join(' · ');
        }
        v.r.setAttribute('class', classe);
        v.info.textContent = estado;
      });
      visuais.fios.forEach(function (f) {
        var s = f.s;
        f.el.setAttribute('class', !s.marcado || s.ejetadoAte > st.t ? 'fio morto' : s.conexoes ? 'fio ativo' : 'fio');
      });
      visuais.lbs.forEach(function (l, k) {
        l.sub.textContent = ALGOS[st.algo].curto;
        if (l.cnt) {
          var abertas = st.servidores.reduce(function (a, s) { return a + s.conexoes; }, 0);
          l.cnt.textContent = abertas + ' conexões';
        }
      });
    }

    // ------------------------------------------------------------ métricas

    var mVazao = LB.metrica('vazão'), mP50 = LB.metrica('p50'), mP99 = LB.metrica('p99'),
      mErro = LB.metrica('erros (10 s)'), mFila = LB.metrica('na fila'), mExtra = LB.metrica(st.cache ? 'cache hit (últimas 200)' : 'recebidas');
    var aviso = el('p', { class: 'lbsim-aviso', 'aria-live': 'polite' });

    function percentil(lista, p) {
      if (!lista.length) return NaN;
      var o = lista.slice().sort(function (a, b) { return a - b; });
      return o[Math.min(o.length - 1, Math.floor(p * o.length))];
    }

    function capacidade() {
      var fator = 1;
      if (st.cache) {
        var taxa = st.hitsRec.length ? st.hitsRec.reduce(function (a, b) { return a + b; }, 0) / st.hitsRec.length : 0;
        fator = taxa * 0.3 + (1 - taxa) * 1.5;
      }
      return st.servidores.reduce(function (a, s) {
        if (!s.vivo || !s.marcado || s.ejetadoAte > st.t) return a;
        return a + s.cap * s.vel * 1000 / (cfg.svc * 1.045 * fator);
      }, 0);
    }

    function metricas() {
      var agora = st.t;
      st.fim = st.fim.filter(function (f) { return agora - f.t <= 10000; });
      var ult5 = st.fim.filter(function (f) { return agora - f.t <= 5000 && !f.erro; }).length;
      var erros = st.fim.filter(function (f) { return f.erro; }).length;
      var recentes = st.lats.slice(-200);
      var p50 = percentil(recentes, 0.5), p99 = percentil(recentes, 0.99);
      var fila = st.servidores.reduce(function (a, s) { return a + s.fila.length; }, 0);
      mVazao.define(LB.n(ult5 / Math.min(5, Math.max(1, agora / 1000)), 1) + '/s');
      mP50.define(isNaN(p50) ? '–' : LB.ms(p50));
      mP99.define(isNaN(p99) ? '–' : LB.ms(p99), p99 > cfg.svc * 5 ? 'erro' : p99 > cfg.svc * 3 ? 'aviso' : 'ok');
      mErro.define(st.fim.length ? LB.pct(erros / st.fim.length, 1) : '–', erros ? 'erro' : 'ok');
      mFila.define(LB.n(fila), fila > st.servidores.length * 6 ? 'erro' : fila > st.servidores.length * 2 ? 'aviso' : '');
      if (st.hitsRec.length > 200) st.hitsRec.splice(0, st.hitsRec.length - 200);
      if (st.cache) {
        var somaHits = st.hitsRec.reduce(function (a, b) { return a + b; }, 0);
        mExtra.define(st.hitsRec.length ? LB.pct(somaHits / st.hitsRec.length) : '–');
      } else {
        mExtra.define(LB.n(st.servidores.reduce(function (a, s) { return a + s.recebidas; }, 0)));
      }

      var cap = capacidade();
      var texto = '', cls = '';
      var mortos = st.servidores.filter(function (s) { return !s.vivo; });
      var mortosNaRotacao = mortos.filter(function (s) { return s.marcado && s.ejetadoAte <= st.t; });
      if (agora < 2500) texto = 'Esquentando...';
      else if (mortosNaRotacao.length && erros) {
        cls = 'ruim';
        texto = st.hc
          ? 'O health check ainda não tirou ' + mortosNaRotacao.map(function (s) { return s.nome; }).join(' e ') + ' da rotação: são ' + st.hcFall + ' checagens falhando, uma a cada ' + LB.ms(st.hcIntervalo) + '.'
          : 'Sem health check, o balanceador continua mandando requisições para ' + mortosNaRotacao.map(function (s) { return s.nome; }).join(' e ') + ', e cada uma espera ' + LB.ms(TIMEOUT) + ' até dar timeout.';
      } else if (cap < st.rps * 0.98) {
        cls = 'ruim';
        texto = 'Chegam ' + LB.n(st.rps) + ' req/s e o que está em rotação aguenta uns ' + LB.n(cap, 1) + '. A fila só cresce, e quando passa de ' + FILA_MAX + ' por servidor o resto leva 503.';
      } else if (p99 > cfg.svc * 3.5 && fila > st.servidores.length) {
        cls = 'ruim';
        texto = 'No total tem capacidade (uns ' + LB.n(cap, 1) + ' req/s para ' + LB.n(st.rps) + ' chegando), mas a distribuição está desigual e algum servidor acumula fila.';
      } else if (st.mudanca != null && (st.algo === 'iphash' || st.algo === 'chash')) {
        texto = 'Na última mudança de servidores, ' + LB.pct(st.mudanca) + ' dos clientes trocaram de destino.';
        cls = st.mudanca > 0.5 ? 'ruim' : 'bom';
      } else {
        cls = 'bom';
        texto = 'Dentro da capacidade: chegam ' + LB.n(st.rps) + ' req/s para uns ' + LB.n(cap, 1) + ' de capacidade.';
      }
      aviso.textContent = texto;
      aviso.className = 'lbsim-aviso ' + cls;
    }

    // ------------------------------------------------------------ controles

    var controles = el('div', { class: 'lbsim-controles' });
    var descAlgo = LB.nota(ALGOS[st.algo].desc);

    if (tem('algo') && cfg.algos.length > 1) {
      controles.appendChild(LB.campo('Algoritmo', LB.escolha(cfg.algos.map(function (a) { return [a, ALGOS[a].nome]; }), st.algo, function (v) {
        st.algo = v; st.mudanca = null;
        st.servidores.forEach(function (s) { s.cw = 0; });
        descAlgo.innerHTML = ALGOS[v].desc;
        zera();
        desenhaEstrutura();
      })));
    }
    if (tem('rps')) {
      controles.appendChild(LB.faixa({ rotulo: 'Requisições por segundo', min: 1, max: dados.nivel === 'final' ? 40 : 24, valor: st.rps, mostra: function (v) { return v + ' req/s'; }, aoMudar: function (v) { st.rps = v; } }));
    }
    if (tem('n')) {
      controles.appendChild(LB.faixa({
        rotulo: 'Servidores', min: cfg.nMin || 1, max: cfg.nMax || 8, valor: st.servidores.length,
        mostra: function (v) { return String(v); },
        aoMudar: function (v) { mudaQuantidade(v); }
      }));
    }
    if (tem('lbs')) {
      controles.appendChild(LB.faixa({ rotulo: 'Balanceadores em paralelo', min: 1, max: 6, valor: st.nLbs, mostra: String, aoMudar: function (v) { st.nLbs = v; montaLbs(); desenhaEstrutura(); } }));
    }
    if (tem('atraso')) {
      controles.appendChild(LB.faixa({ rotulo: 'Intervalo dos relatórios de carga', min: 0, max: 2000, passo: 100, valor: st.atraso, mostra: LB.ms, aoMudar: function (v) { st.atraso = v; montaLbs(); } }));
    }
    if (tem('velocidade')) {
      controles.appendChild(LB.faixa({ rotulo: 'Velocidade da simulação', min: 0.25, max: 3, passo: 0.25, valor: 1, mostra: function (v) { return LB.n(v, 2) + 'x'; }, aoMudar: function (v) { st.vel = v; } }));
    }

    var marcas = el('div', { class: 'lbsim-controles' });
    if (tem('lento') && dados.nivel !== 'final') {
      marcas.appendChild(LB.check('Um servidor lento (o último, a 35% da velocidade)', !!cfg.vel, function (on) {
        st.servidores.forEach(function (s, i) { s.vel = on && i === st.servidores.length - 1 ? 0.35 : 1; });
      }));
    }
    var hcControles = el('div', { class: 'lbsim-controles' });
    if (tem('hc')) {
      marcas.appendChild(LB.check('Health check ativo', st.hc, function (on) { st.hc = on; st.proxHC = st.t; hcControles.hidden = !on; }));
      hcControles.appendChild(LB.faixa({ rotulo: 'Intervalo do health check', min: 250, max: 5000, passo: 250, valor: st.hcIntervalo, mostra: LB.ms, aoMudar: function (v) { st.hcIntervalo = v; } }));
      hcControles.appendChild(LB.faixa({ rotulo: 'Falhas seguidas para tirar (fall)', min: 1, max: 6, valor: st.hcFall, mostra: String, aoMudar: function (v) { st.hcFall = v; } }));
      hcControles.hidden = !st.hc;
    }
    if (tem('retry')) marcas.appendChild(LB.check('Retry em outro servidor', st.retry, function (on) { st.retry = on; }));
    if (tem('ejecao')) marcas.appendChild(LB.check('Ejeção passiva (3 erros seguidos)', st.ejecao, function (on) { st.ejecao = on; }));
    if (tem('cache')) marcas.appendChild(LB.check('Servidores com cache local', st.cache, function (on) { st.cache = on; st.hitsRec = []; st.servidores.forEach(function (s) { s.cacheMap.clear(); s.hits = s.misses = 0; }); }));

    var listaServ = el('div', { class: 'lbsim-servidores' });
    function atualizaListas() {
      listaServ.textContent = '';
      if (!tem('derrubar') && !tem('pesos')) return;
      st.servidores.forEach(function (s) {
        var itens = [el('strong', { text: s.nome })];
        if (tem('derrubar')) {
          itens.push(el('div', { class: 'lblab-botoes' }, [
            LB.botao(s.vivo ? 'Desligar' : 'Religar', function () {
              var antes = mapa(candidatos());
              s.vivo = !s.vivo;
              atualizaListas();
              if (!st.hc) setTimeout(function () { registraMudanca(antes); }, 0);
            }, s.vivo ? 'perigo' : '')
          ]));
        }
        if (tem('pesos')) {
          var f = LB.faixa({ rotulo: 'peso', min: 1, max: 8, valor: s.peso, mostra: String, aoMudar: function (v) { s.peso = v; st.servidores.forEach(function (x) { x.cw = 0; }); } });
          itens.push(f);
          itens.push(el('span', { text: 'atende ' + s.cap + ' por vez' }));
        }
        if (tem('lento') && dados.nivel === 'final') {
          itens.push(LB.check('lento', s.vel < 1, function (on) { s.vel = on ? 0.35 : 1; }));
        }
        listaServ.appendChild(el('div', { class: 'lbsim-servidor' }, itens));
      });
    }

    function mudaQuantidade(n) {
      var antes = mapa(candidatos());
      while (st.servidores.length < n) st.servidores.push(novoServidor(st.servidores.length));
      while (st.servidores.length > n) {
        var s = st.servidores.pop();
        s.fila.concat(s.servico).forEach(function (r) { r.fase = 'fim'; });
        st.reqs.forEach(function (r) { if (r.srv === s && (r.fase === 'ida' || r.fase === 'pendurada')) { r.fase = 'chega'; r.tf = st.t; r.srv = null; } });
      }
      registraMudanca(antes);
      desenhaEstrutura();
      atualizaListas();
    }

    function zera() {
      st.reqs.forEach(function (r) { r.fase = 'fim'; });
      st.reqs = []; st.lats = []; st.fim = []; st.hitsRec = []; st.mudanca = null;
      st.servidores.forEach(function (s) {
        s.servico = []; s.fila = []; s.conexoes = 0; s.recebidas = 0; s.ok = 0; s.erros = 0;
        s.cacheMap.clear(); s.hits = 0; s.misses = 0; s.ewma = cfg.svc; s.cw = 0; s.ejetadoAte = 0;
      });
      st.t = 0; st.proxChegada = 0; st.proxHC = 0;
      montaLbs();
    }

    var laco;
    var botaoPausa = LB.botao('Pausar', function () {
      var p = !laco.pausado();
      laco.pausa(p);
      botaoPausa.textContent = p ? 'Continuar' : 'Pausar';
    }, 'sec');
    var botoes = el('div', { class: 'lblab-botoes' }, [botaoPausa, LB.botao('Recomeçar', function () { zera(); desenhaEstrutura(); }, 'sec')]);

    raiz.appendChild(el('div', { class: 'lbsim' }, [
      controles,
      marcas.childNodes.length ? marcas : null,
      hcControles.childNodes.length ? hcControles : null,
      cfg.algos.length > 1 ? descAlgo : null,
      palco,
      el('div', { class: 'lblab-legenda' }, [
        el('span', { style: '--cor: var(--lb-tinta-2)', text: 'requisição indo' }),
        el('span', { style: '--cor: var(--lb-ok)', text: 'resposta' }),
        el('span', { style: '--cor: var(--lb-erro)', text: 'erro ou timeout' }),
        el('span', { style: '--cor: var(--lb-fila)', text: 'esperando na fila' }),
        tem('derrubar') ? el('span', { text: 'clique num servidor para desligar' }) : null
      ]),
      el('div', { class: 'lblab-metricas' }, [mVazao.raiz, mP50.raiz, mP99.raiz, mErro.raiz, mFila.raiz, mExtra.raiz]),
      aviso,
      listaServ,
      botoes
    ]));

    desenhaEstrutura();
    atualizaListas();
    var acumulado = 0;
    laco = LB.laco(raiz, function (dt) {
      var total = dt * st.vel;
      // passos de no máximo 20 ms para não pular eventos
      while (total > 0) { var d = Math.min(20, total); passo(d); total -= d; }
      desenha();
      acumulado += dt;
      if (acumulado > 400) { acumulado = 0; metricas(); }
    });
  };
})();
