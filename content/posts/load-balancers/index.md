+++
title = "Load balancers, do round robin no DNS ao Gateway API"
date = "2026-11-25T08:00:00-03:00"
draft = true
description = "Como se distribui tráfego entre servidores, da caixa de 1996 ao kube-proxy: algoritmos, hash consistente, health checks, L4 e L7, C10K, hyperscalers, Kubernetes, Gateway API e API gateways, com um simulador que cresce ao longo do texto."
tags = ["load-balancer", "redes", "linux", "kubernetes", "sre", "historia"]
sumarioNivel = 2
estilos = ["lb.css"]
scripts = ["lb.js", "lb-tempo.js", "lb-sim.js", "lb-labs.js", "lb-k8s.js"]

[cover]
image = "capa.webp"
alt = "Um arco por onde passa um fluxo de requisições que se divide em cinco fluxos até cinco servidores, um deles sendo drenado"
relative = true
+++

Em 40 semanas, o servidor web do NCSA, o laboratório que fez o Mosaic, passou de 91 mil para pouco mais de 1,5 milhão de requisições por semana. O relatório fala num crescimento médio de quase 11% por semana. Entre outubro e dezembro de 1993 a demanda passou da capacidade da máquina, e a máquina maior que entrou no lugar também saturou depois de 1 milhão de requisições por semana. O pico era de 20 requisições por segundo, e o servidor caía por falta de processos e de buffers de rede.

A saída foi dividir. Quatro máquinas, misturando HP, IBM e Sun, os mesmos documentos num sistema de arquivos compartilhado e um BIND modificado que devolvia o endereço de uma delas de cada vez. Funcionou. E logo no relato que a equipe publicou em 1994 aparece o problema que acompanha o assunto até hoje: "por volta de 5 de abril, a www2 começou a receber um número desproporcional de requisições".

Dividir a carga é fácil. Dividir bem é o difícil, e é disso que trata este texto: como se distribui tráfego entre servidores, o que cada camada da rede deixa o balanceador ver, como os algoritmos se comportam quando os servidores não são iguais, e o caminho que a indústria fez do DNS round robin de 1993 até a Gateway API do Kubernetes. É uma aula técnica e uma aula de história ao mesmo tempo, porque quase toda escolha de projeto que se faz hoje responde a um problema que alguém teve antes.

O texto é longo de propósito. As seções são independentes, então dá para ir direto ao que interessa pelo sumário. Os quadros com a marca bicolor no título são interativos. O principal deles é um simulador que aparece sete vezes ao longo do texto e ganha controles a cada aparição: começa com um servidor e termina com algoritmos, health checks, retries, cache e vários balanceadores ao mesmo tempo. Tudo roda no seu navegador, sem chamar servidor nenhum.

## O que se repete sobre load balancers e não é bem assim {#mitos}

Cada item leva à seção que explica.

- **"Round robin divide igualmente."** Divide igualmente as requisições, não o trabalho. Com um servidor mais lento ou uma requisição mais cara, a fila cresce num só. Está em [Como o balanceador escolhe](#algoritmos).
- **"Least connections é sempre melhor."** Com vários balanceadores olhando a mesma frota com informação atrasada, todos mandam para o mesmo servidor ao mesmo tempo. Está em [Duas escolhas](#p2c).
- **"DNS round robin é balanceamento."** É distribuição de nomes. Quem decide para onde vai o tráfego são os caches dos resolvedores, e eles não sabem se o servidor está vivo. Está em [Antes da caixa](#antes).
- **"O servidor vê o IP do cliente."** Só se o balanceador não trocar o endereço de origem (NAT só de destino, DSR, túnel) ou repassar o endereço num cabeçalho ou no PROXY protocol. Proxy L7 e L4 com SNAT escondem o cliente. Está em [L4 e L7](#camadas).
- **"Balanceador L4 serve para gRPC."** Não serve bem. HTTP/2 manda tudo por uma conexão longa, e o balanceador L4 só decide quando a conexão abre. Está em [HTTP/2, gRPC e conexões longas](#http2).
- **"Sticky session resolve sessão."** Resolve até o servidor cair, a frota mudar de tamanho ou milhares de clientes saírem pelo mesmo IP de operadora. Está em [Hash, afinidade e cache](#hash).
- **"Health check evita erro."** Ele só tira o servidor depois de algumas falhas seguidas. Até lá, cada requisição enviada a ele falha, e se ele estiver travado em vez de morto, cada uma ainda espera o timeout. Está em [Saúde](#saude).
- **"Retry aumenta a disponibilidade."** Sem orçamento de retry, ele multiplica a carga justamente quando o sistema está mais frágil. Está em [Saúde](#saude).
- **"Ingress e Gateway API são a mesma coisa com YAML diferente."** A Gateway API separa quem opera a infraestrutura de quem publica rotas, e tem regras de precedência e divisão de tráfego que o Ingress nunca teve. Está em [Ingress e Gateway API](#gateway-api).
- **"API gateway é um balanceador com outro nome."** O gateway decide quem pode chamar, quanto e em que formato. A escolha do servidor é a parte menos interessante dele. Está em [API gateway](#api-gateway).

## O que um balanceador faz {#o-que-e}

Um balanceador de carga recebe conexões ou requisições num endereço só e as distribui entre vários servidores que fazem o mesmo trabalho. Esse endereço único costuma ser chamado de VIP (virtual IP), e o conjunto de servidores, de pool, backend, upstream ou target group, dependendo do produto.

Toda implementação, da caixa da F5 ao kube-proxy, resolve ou delega quatro problemas:

1. **Descobrir os servidores.** Uma lista num arquivo, um registro de DNS, uma API de nuvem, os endpoints de um Service do Kubernetes.
2. **Saber quem está saudável.** Checagens ativas, observação dos erros reais, ou as duas coisas.
3. **Escolher um servidor para cada conexão ou requisição.** É o algoritmo de balanceamento, e é onde a maior parte da teoria está.
4. **Levar o tráfego até ele e trazer a resposta de volta.** Tradução de endereço, túnel, uma segunda conexão TCP. Essa parte define o que o balanceador consegue enxergar e quanto ele custa.

O motivo de existir é simples de mostrar. Um servidor atende um número limitado de requisições ao mesmo tempo. Quando chega mais do que isso, o excesso espera numa fila, e o tempo de resposta passa a ser dominado pela espera, não pelo processamento.

{{< lb lab="simulador" nivel="intro" titulo="Um servidor, depois vários" >}}

Com um servidor, chegam 5 requisições por segundo e ele dá conta de pouco mais de 2. A fila não para de crescer, e quando passa de 24 o resto recebe 503. Suba para dois servidores e a fila ainda cresce, mais devagar: a capacidade total fica um pouco abaixo da demanda. Com três, o tempo de resposta cai para perto do tempo de processamento. Esse comportamento não é linear. Perto do limite da capacidade, um pouco mais de carga produz muito mais fila, e é por isso que sistemas que trabalham a 90% de utilização têm um p99 tão pior que os que trabalham a 70%.

Os quadradinhos de cada servidor são as vagas de processamento, as bolinhas roxas são a fila, e o p99 é o tempo abaixo do qual ficam 99% das respostas. É a métrica que este texto mais vai usar, porque a média esconde exatamente o que dá errado.

## Antes da caixa: DNS round robin {#antes}

{{< ilustra src="multidao.webp" alt="Um escritório dos anos 1990 com um único computador sobre a mesa, uma fila enorme de envelopes entrando pela porta e alguém trazendo um segundo computador num carrinho" >}}

A primeira forma de balanceamento da web não precisava de equipamento nenhum. Um nome com vários registros A, e um servidor de DNS que muda a ordem deles a cada resposta.

O código que fez isso virar padrão foi escrito por Marshall Rose e entrou no desenvolvimento do BIND 4.9.2 em 1993, versão que saiu em fevereiro de 1994. O registro de mudanças da época conta que o `ROUND_ROBIN` de Rose entrou de última hora na versão, e a documentação explica que a lista de endereços era girada em uma posição a cada acesso. Ele substituiu uma proposta anterior de Bryan Beecher, da Universidade de Michigan, que usava um tipo de registro próprio para a mesma coisa. Em 1995 a [RFC 1794](https://www.rfc-editor.org/rfc/rfc1794), de T. Brisco, documentou o histórico e propôs gerar a zona por um programa externo que ordena os endereços pela carga dos servidores, numa subzona separada com TTL curto.

O NCSA fez exatamente isso: quatro servidores, `www1` a `www4`, e um BIND alterado que só girava os endereços marcados como servidores HTTP, com TTL de duas horas. E foi aí que a `www2` passou a receber mais do que as outras.

A equipe do NCSA suspeitou do cache e não chegou a fechar a conta. Hoje o motivo é conhecido, e é estrutural. O servidor autoritativo gira a lista a cada consulta, mas quem consulta não é o usuário: é o resolvedor da operadora, da empresa ou de um serviço público. Ele guarda a resposta pelo TTL e entrega a mesma ordem para todos os seus usuários até o prazo vencer. A fatia de tráfego de cada servidor passa a depender de qual resolvedor perguntou por último, e resolvedores têm tamanhos muito diferentes.

{{< lb lab="dnsrr" titulo="DNS round robin com resolvedores de tamanhos diferentes" >}}

Com três servidores, o ideal seria 33% para cada. No quadro, a maior fatia passa fácil de 50%, porque um único resolvedor atende um terço dos usuários. Escolha "cai sem aviso" e veja o outro problema: o DNS não sabe que o servidor morreu, e os usuários que receberam aquele endereço primeiro continuam indo até ele. Escolha "sai do DNS" e meça quanto tempo ele continua recebendo tráfego depois de removido. O modelo é otimista, porque supõe que todo resolvedor respeita o TTL e que nenhum cliente guarda a resposta por conta própria. Na prática, navegadores, JVMs e bibliotecas de HTTP guardam.

Isso não quer dizer que DNS não sirva para balancear. Serve para dividir tráfego entre regiões e entre provedores, em escala de minutos, e é assim que CDNs e serviços globais o usam até hoje (o [post sobre DNS](/posts/desmistificando-dns-em-2026/) tem a parte de cache e TTL em detalhe). O que ele não faz é reagir em segundos, nem saber da saúde ou da carga de cada servidor. Willy Tarreau, o autor do HAProxy, resumiu isso num [texto de 2006](http://wtarreau.blogspot.com/2006/11/making-applications-scalable-with-load.html): DNS round robin não oferece disponibilidade nenhuma, e serve como complemento, não como solução principal.

## A caixa: 1996 a 2000 {#a-caixa}

{{< ilustra src="appliance.webp" alt="Um equipamento de rede de rack exposto num pedestal de museu, com etiqueta de preço e corda de veludo na frente" >}}

No fim de 1995, Robert Andrews, webmaster da Netscape, tinha uns dez servidores atrás de DNS round robin e o mesmo problema do NCSA: o cache dos resolvedores deixava a carga torta. A conversa dele com a Network Translation Inc., uma empresa de uns dez funcionários e consultores em Palo Alto, virou um produto. John Mayes, que estava lá, conta que o aparelho ficava na rede como uma bridge transparente, mas fazia o balanceamento da camada 3 para cima, com até 1.024 servidores reais atrás, escrita por Brantley Coile e Richard Howes, e que escolhia o servidor pelo tempo de resposta.

A Cisco comprou a NTI em dezembro de 1995 e anunciou o produto, o LocalDirector, em fevereiro de 1996. Em julho ele já era entregue em volume, prometendo mais de 1 milhão de sessões TCP e mais de 45 Mbit/s.

O mercado apareceu de uma vez:

- **F5.** Fundada em fevereiro de 1996. O primeiro BIG/ip Controller saiu em julho de 1997. O prospecto de abertura de capital de 1999 chama a categoria de "Internet traffic management".
- **Alteon WebSystems.** Fundada em março de 1996, vendendo a partir de 1997. O ACEdirector, de 1998, era vendido como "web switching": balanceamento dentro de um switch Ethernet.
- **ArrowPoint.** Fundada em 1997, lançou o CS-100 no fim de 1998 com o nome de "content switching": decidir o destino pelo conteúdo da requisição HTTP, não só pelo endereço.
- **Foundry**, com a linha ServerIron de camadas 4 a 7 em 1998, **Radware**, que começou a operar em 1997, **Coyote Point**, com o Equalizer, e **Resonate**, que vendia o balanceamento como software, o Central Dispatch, já em 1997.

A IBM seguiu outro caminho, em software: o Network Dispatcher, [descrito num artigo de 1998](http://web.archive.org/web/2000/http://www7.scu.edu.au/programme/fullpapers/1899/com1899.htm), distribuiu o tráfego dos sites das Olimpíadas de Atlanta, em 1996, da partida de Deep Blue contra Kasparov e das Olimpíadas de Inverno de 1998. No pico das Olimpíadas de 1996 ele recebia cerca de 600 conexões por segundo, e as respostas dos servidores já voltavam por outro caminho de rede, sem passar por ele, a mesma ideia que depois ganharia o nome de DSR.

Cada fabricante tinha um nome para a mesma coisa, o que diz muito sobre um mercado novo. O termo que acabou vencendo, Application Delivery Controller, só se firma nos relatórios do Gartner na segunda metade da década de 2000.

O fim da década foi o auge da bolha. Em maio de 2000 a Cisco anunciou a compra da ArrowPoint por cerca de US$ 5,7 bilhões em ações. Em julho a Nortel anunciou a da Alteon por US$ 7,8 bilhões, também em ações. A ArrowPoint tinha faturado US$ 12,4 milhões em 1999.

O que essas caixas resolviam, comparadas ao DNS, era o essencial: um endereço único que não muda, a decisão tomada a cada conexão em vez de a cada TTL, e o servidor doente fora da rotação em segundos. O preço também era o de um equipamento de rede, e por isso elas ficavam em pares ativo-passivo, no ponto de entrada do data center, onde cada uma era um ponto único de gargalo. Essa topologia vai durar até a década seguinte, quando o Google, a Microsoft e o Facebook passam a publicar por que a abandonaram.

## O tamanho do problema, década a década {#escala}

Cada geração de balanceador respondeu a uma web de outro tamanho. Alguns números ajudam a dimensionar.

Matthew Gray, do MIT, contou os sites da web enquanto ela começava: 130 em junho de 1993, 10 mil no fim de 1994, 100 mil em janeiro de 1996. A Netcraft começou sua pesquisa em agosto de 1995 com 18.957 sites, passou de 1 milhão em abril de 1997, de 100 milhões em novembro de 2006 e de 1 bilhão em setembro de 2014. Na pesquisa de setembro de 2026 eram 1,47 bilhão, com a ressalva de que a Netcraft conta nomes, e a maior parte deles não tem conteúdo ativo.

A Cisco publicou uma tabela que resume o crescimento do tráfego melhor que qualquer gráfico. A internet inteira trafegava 100 GB por dia em 1992, 100 GB por hora em 1997 e 100 GB por segundo em 2002. Em 2017 eram 46.600 GB por segundo.

{{< svg src="trafego.svg" caption="Tráfego global da internet, em GB por segundo, escala logarítmica. Dados da Cisco (VNI 2017–2022). Cada linha horizontal é dez vezes a anterior." >}}

São quase oito ordens de grandeza em 25 anos. No mesmo período os usuários foram de menos de 10 milhões para mais de 3 bilhões, e chegaram a 6,3 bilhões em 2026, segundo a União Internacional de Telecomunicações. No Brasil, a internet comercial começou em maio de 1995, com a portaria que criou o Comitê Gestor e a norma que autorizou o acesso pela rede pública de telecomunicações. O IX.br, o ponto de troca de tráfego do país, chegou a 55 Tbit/s agregados em 25 de junho de 2026, durante a Copa do Mundo.

O crescimento médio é o problema fácil, porque dá para planejar. O difícil é o pico.

### Quando a multidão chega de uma vez {#multidao}

No começo de 1999, Stephen Adler, físico do Laboratório Nacional de Brookhaven, publicou uma análise dos logs do servidor dele depois de um link no Slashdot: a taxa passou de cerca de 30 para mais de 250 acessos por minuto em uns 15 minutos. O texto se chamava "The Slashdot Effect", e o nome, que já circulava, pegou.

Os casos grandes vieram depois:

- **3 de fevereiro de 1999.** O webcast de um desfile da Victoria's Secret, transmitido pela Broadcast.com, tinha servidores preparados para entre 250 mil e 500 mil espectadores simultâneos. O vídeo saiu picotado.
- **11 de setembro de 2001.** A CNN.com viu a demanda subir uma ordem de grandeza em 15 minutos, com os acessos dobrando a cada 7 minutos. No dia foram 132 milhões de páginas, quase dez vezes o normal, com 85% de disponibilidade. A equipe [relatou depois](https://www.usenix.org/conference/lisa-2001/cnncom-facing-world-crisis) que só somar servidores não resolveu, porque as falhas vinham em cascata. Foi preciso derrubar o tráfego de propósito para os servidores voltarem, subir de uns 10 para uns 52 servidores e reduzir a página inicial a um logo, uma foto e 1.247 bytes de HTML, pouco o bastante para caber num quadro Ethernet.
- **25 de junho de 2009.** A busca pela morte de Michael Jackson foi tão concentrada que o Google News achou que era um ataque automatizado e mostrou a página de erro por cerca de 25 minutos. A Wikipédia recebeu perto de 1 milhão de acessos ao artigo dele numa hora.
- **1º de outubro de 2013.** Segundo o [relatório do inspetor-geral](https://oig.hhs.gov/documents/evaluation/2981/OEI-06-14-00350-Complete%20Report.pdf) do Departamento de Saúde americano, o HealthCare.gov recebeu 250 mil usuários simultâneos no lançamento, muito acima da capacidade planejada, e as quedas começaram em menos de duas horas. Uma reportagem da revista Time mostrou depois que a capacidade real era bem menor que a planejada, então o site não aguentaria nem a demanda prevista. No primeiro dia, seis pessoas conseguiram concluir a inscrição.
- **Julho de 2016.** O Pokémon GO foi planejado para um tráfego de referência, com uma estimativa de pior caso de cinco vezes isso. Chegou a [cinquenta vezes](https://cloud.google.com/blog/products/containers-kubernetes/bringing-pokemon-go-to-life-on-google-cloud). Uma das mudanças feitas às pressas foi trocar o balanceador de rede pelo balanceador HTTP do Google Cloud.
- **Abril de 2020.** O cadastro do auxílio emergencial da Caixa passou de 10 milhões de acessos no primeiro dia antes das três da tarde, e o aplicativo Caixa Tem ganhou depois uma fila de entrada para controlar o acesso simultâneo.
- **15 de novembro de 2022.** A pré-venda da turnê de Taylor Swift no Ticketmaster recebeu 3,5 bilhões de requisições, quatro vezes o maior pico anterior da empresa.

Nenhum desses casos se resolveu só com balanceador. Quando a demanda passa de uma ordem de grandeza acima da capacidade, as ferramentas são outras: reduzir o que cada requisição custa, como fez a CNN; recusar parte do tráfego cedo e barato, antes que ele consuma recursos (load shedding); ou pôr os usuários numa fila explícita, a sala de espera virtual que hoje é padrão em vendas de ingresso e em serviços públicos. O balanceador entra como o lugar onde essas decisões são aplicadas, porque é o primeiro componente que vê cada requisição.

## C10K: o gargalo era o próprio servidor {#c10k}

{{< ilustra src="c10k.webp" alt="À esquerda, uma multidão de pessoas, cada uma segurando um balão por um fio, com os fios embaraçados; à direita, uma única pessoa numa mesa telefônica com dezenas de cabos ligados a balões organizados" >}}

Em 1999 Dan Kegel publicou uma página chamada [The C10K problem](http://www.kegel.com/c10k.html). A pergunta era direta: o hardware já permite atender dez mil clientes ao mesmo tempo numa máquina só, então por que os servidores não atendem? A conta dele, na primeira versão da página, era de uma máquina de 500 MHz, 1 GB de memória e seis placas de 100 Mbit/s, por uns US$ 3 mil. Dividida por dez mil clientes, sobrava 50 kHz de CPU, 100 KB de memória e 60 kbit/s de banda para cada um. Era bastante. O que faltava era software que não desperdiçasse.

O desperdício estava no modelo de programação. Um servidor precisa esperar dado de muitas conexões ao mesmo tempo, e havia três jeitos de fazer isso:

- **Um processo ou uma thread por conexão.** Cada fluxo faz `read()` e fica bloqueado até o dado chegar. É o modelo mais fácil de escrever e o que o Apache usava no `prefork`. O custo é a memória de cada processo ou pilha e uma troca de contexto para cada pedaço de dado que chega, multiplicada por milhares de fluxos.
- **Um loop com `select()` ou `poll()`.** Uma thread entrega ao kernel a lista de todos os descritores que quer vigiar e recebe de volta quais estão prontos. O problema é que a lista inteira atravessa a fronteira entre usuário e kernel a cada chamada, e os dois lados percorrem tudo, mesmo quando só um descritor acordou. O `select()` tem ainda um limite fixo, o `FD_SETSIZE`, que no glibc é 1024: nenhum descritor de número 1024 ou maior cabe no conjunto.
- **Notificação por evento.** O programa registra o interesse uma vez, e o kernel mantém a lista do que ficou pronto. Cada espera devolve só o que interessa. Em 1999 isso existia de forma incompleta, com sinais de tempo real no Linux e o `/dev/poll`, que apareceu discretamente num patch do Solaris 7 e oficialmente no Solaris 8.

Havia ainda uma quarta saída, mais radical, que a página também listava: pôr o servidor web dentro do kernel. Ela teve vida curta e está em [Curiosidades](#khttpd).

O Windows já tinha resolvido o problema por outro caminho, com as I/O completion ports, presentes desde o NT 3.5, de 1994. No Unix, a resposta veio em duas implementações. O [kqueue](https://people.freebsd.org/~jlemon/papers/kqueue.pdf), de Jonathan Lemon, entrou no FreeBSD 4.1, em julho de 2000. O epoll, de Davide Libenzi, foi proposto em 2001, entrou na série de desenvolvimento 2.5 do Linux em outubro de 2002 e chegou à versão estável no Linux 2.6.0, em dezembro de 2003.

{{< lb lab="c10k" titulo="Quanto custa vigiar dez mil conexões" >}}

Escolha `select()` com 10 mil conexões e veja que ele nem funciona. Troque para `poll()` e conte o trabalho por rodada: com 1% das conexões ativas, 99% do esforço é conferir quem não tem nada. Com epoll, o custo acompanha a atividade, não o número de conexões abertas. É essa propriedade que fez servidores com dezenas de milhares de conexões ociosas, como os de long polling e depois de WebSocket, virarem coisa comum.

Os números do quadro são estimativas declaradas na nota, e servem para comparar ordens de grandeza. O ponto não depende deles: com um processo por conexão, dez mil clientes custam gigabytes antes de fazer qualquer trabalho útil.

### Thundering herd {#thundering-herd}

Resolver a espera não resolveu tudo. Quando vários processos esperam conexões no mesmo socket, cada conexão nova acorda todos, um aceita e o resto volta a dormir. É o thundering herd, medido no Linux 2.2 por Steve Molloy e Chuck Lever num artigo de 2000. O `accept()` bloqueante passou a acordar um processo só ainda na série 2.3, mas quem espera o socket por prontidão, com `select()`, `poll()` ou epoll, continuou acordando todo mundo, porque cada processo vigia o socket pela sua própria espera. É por isso que o nginx tinha um `accept_mutex`.

A correção veio em duas frentes. O `SO_REUSEPORT`, no Linux 3.9 de 2013, com patches de Tom Herbert, do Google, permite que vários processos abram sockets na mesma porta e deixa o kernel distribuir as conexões entre eles. O `EPOLLEXCLUSIVE`, no Linux 4.5 de 2016, de Jason Baron, da Akamai, faz o epoll acordar um ou poucos dos interessados em vez de todos. Nenhuma das duas resolve o equilíbrio sozinha. A Cloudflare [mostrou em 2017](https://blog.cloudflare.com/the-sad-state-of-linux-socket-balancing/), com workers do nginx, que com um socket compartilhado o epoll acorda quase sempre o último processo que voltou a esperar, e um worker fica com a maior parte da carga. Com `SO_REUSEPORT` a carga se espalha melhor, mas a distribuição é por hash e não por carga: um worker travado continua recebendo conexões, e no teste deles a latência máxima dobrou.

### Depois do C10K {#depois-do-c10k}

"C100K" e "C1M" aparecem em conversas e palestras, mas não têm uma origem citável como a página de Kegel. São variações do nome. O que existe são marcos, publicados por quem chegou lá:

- **2008.** Richard Jones, da Last.fm, mostrou um servidor de comet em Erlang e Mochiweb segurando 1 milhão de conexões abertas, num teste com clientes simulados.
- **Janeiro de 2012.** O WhatsApp contou, num post chamado "1 million is so 2011", que tinha passado de 2 milhões de conexões TCP simultâneas num único servidor FreeBSD rodando Erlang.
- **Fevereiro de 2013.** Robert Graham apresentou no ShmooCon o "C10M": 10 milhões de conexões e 10 milhões de pacotes por segundo numa máquina que, pelas contas dele, custava uns US$ 1.200. A tese dele era que, nessa escala, o kernel vira o gargalo, e o caminho dos pacotes tem de sair dele.
- **Novembro de 2015.** O framework Phoenix chegou a 2 milhões de WebSockets num servidor de 40 núcleos e 128 GB.

A tese de Graham se apoiava em ferramentas que já existiam. O DPDK, criado pela Intel em 2010 e aberto à comunidade em 2013, entrega a placa de rede inteira a um programa em espaço de usuário. O netmap, de Luigi Rizzo, ganhou o prêmio de melhor artigo no USENIX ATC de 2012 fazendo o mesmo por outro caminho. A resposta do próprio Linux veio depois: o io_uring, de Jens Axboe, no Linux 5.1 de 2019, para I/O assíncrono de verdade, e o XDP, que aparece adiante na parte dos hyperscalers.

{{< lb lab="limite" titulo="Até onde vai uma máquina" >}}

Mexa nos valores e veja quem vira o gargalo. Com memória de servidor atual, a conta de memória por conexão deixou de ser a primeira a estourar há muito tempo. O limite de descritores por processo também se ajusta: o `ulimit -n` costuma vir com 1024, e o teto dele, o `fs.nr_open`, é 1.048.576 no kernel e bem maior em distribuições com systemd. O que sobra são as coisas que essa conta não inclui: CPU para TLS, pacotes por segundo que a placa e o kernel aguentam, a tabela de conntrack, e a taxa de conexões novas. Para um balanceador, essa última costuma ser a que pesa, e ela aparece em [Portas efêmeras e TIME_WAIT](#portas).

## O software: LVS, HAProxy e nginx {#software}

Enquanto o C10K era discutido, o balanceamento começava a virar software livre.

### LVS {#lvs}

Em maio de 1998, Wensong Zhang publicou o Linux Virtual Server, um patch para o kernel 2.0 que fazia balanceamento na camada 4 com tradução de endereço (o modo NAT) e round robin. O modo de túnel IP-in-IP veio em novembro de 1998 e o de roteamento direto, o DSR, em maio de 1999. Em 2003 o IPVS, a parte do LVS que fica no kernel, entrou oficialmente no Linux, no 2.4.23 e no 2.6.0. Em volta dele surgiram o ldirectord, de Jacob Rief, por volta de 1999, e o [keepalived](https://github.com/acassen/keepalived), de Alexandre Cassen, que existe desde pelo menos 2001 e junta health check e failover de VIP com VRRP.

O IPVS nunca parou de ganhar algoritmos. Os dez que entraram no kernel em 2003 incluíam round robin e least connections, com e sem peso, hash de origem e de destino, duas variantes de localidade e dois de menor atraso esperado (`sed` e `nq`). Em 2018 entrou o `mh`, que é o hash do Maglev do Google, e em 2021, no Linux 5.12, o `twos`, que implementa as "duas escolhas" explicadas em [P2C](#p2c). Boa parte da infraestrutura que se chama de "balanceador de rede" foi esse código por muitos anos, inclusive o modo IPVS do kube-proxy, que o Kubernetes deprecou na 1.35 em favor do nftables, como aparece [mais adiante](#kubernetes).

### HAProxy {#haproxy}

Willy Tarreau começou a escrever o HAProxy em novembro de 2000. A versão 1.0.0 é de dezembro de 2001. O problema dele era concreto: uma aplicação lenta derrubava os balanceadores de hardware da empresa onde trabalhava, e ele pôs o proxy dele atrás das caixas para assumir o trabalho de camada 7 que elas faziam mal, principalmente a persistência de sessão por cookie.

A sequência de versões conta a evolução do próprio assunto. A 1.1, de 2002, trouxe health checks e inserção de cookie. A série 1.2, aberta em 2003, ganhou epoll na 1.2.5, em 2005. A série 1.3, de 2006, separou frontends de backends no começo de 2007 e trouxe ACLs, ou seja, roteamento pelo conteúdo, alguns meses depois. A 1.5, de 2014, terminou TLS sem ajuda externa. Em 2021 a empresa por trás do projeto [publicou](https://www.haproxy.com/blog/haproxy-forwards-over-2-million-http-requests-per-second-on-a-single-aws-arm-instance) mais de 2 milhões de requisições HTTP por segundo encaminhadas por uma única instância ARM de 64 núcleos na AWS.

Um detalhe recente mostra como o consenso sobre algoritmos mudou: a partir do HAProxy 3.3, de novembro de 2025, um backend sem algoritmo configurado usa `random`, e não mais `roundrobin`. O `random` do HAProxy, por padrão, sorteia dois servidores e fica com o menos carregado.

### nginx {#nginx}

Igor Sysoev começou o nginx na primavera de 2002, enquanto trabalhava no portal russo Rambler. O código foi aberto em 4 de outubro de 2004, aniversário do Sputnik, como versão 0.1.0. O capítulo sobre o nginx no livro *The Architecture of Open Source Applications* diz que ele foi feito para resolver o problema do C10K, e a arquitetura mostra isso: poucos processos de trabalho, cada um com um loop de eventos sobre epoll ou kqueue, atendendo milhares de conexões. Em março de 2007, segundo o site do projeto, o nginx servia ou fazia proxy de cerca de 20% dos hosts virtuais russos.

O que fez o nginx se espalhar como balanceador foi ele ser, ao mesmo tempo, servidor de arquivos estáticos, proxy reverso, terminador de TLS e cache, com configuração legível. A NGINX, Inc. foi fundada em 2011 e comprada pela F5 em 2019, por cerca de US$ 670 milhões. Sysoev saiu em 2022. Depois vieram dois forks de ex-desenvolvedores: o Angie, de outubro de 2022, e o [freenginx](https://freenginx.org/), anunciado por Maxim Dounin em fevereiro de 2024 depois de uma divergência com a F5 sobre a política de segurança do projeto.

A divisão entre versão livre e comercial também andou. O `least_time`, que escolhe o servidor pelo tempo de resposta, e o `sticky`, para afinidade de sessão por cookie, eram exclusivos do NGINX Plus e entraram na versão aberta em 2026, nas versões 1.31.0 e 1.29.6. Health check ativo e `slow_start` continuam comerciais.

O Apache httpd também ganhou um balanceador, o `mod_proxy_balancer`, na versão 2.2, de dezembro de 2005, e o MPM `event`, baseado em epoll e kqueue, virou padrão estável na 2.4, de 2012. Mas a essa altura o servidor web e o balanceador já tinham começado a se separar em peças diferentes da arquitetura.

## Como o balanceador escolhe {#algoritmos}

O algoritmo responde a uma pergunta só: para qual servidor vai esta conexão ou requisição. Os mais simples não olham nada além da lista de servidores. Os mais elaborados olham conexões abertas, tempo de resposta, pesos e a própria requisição.

O round robin percorre a lista em ordem. O aleatório sorteia. Na média os dois dão o mesmo resultado, e ambos supõem que todo servidor é igual e toda requisição custa o mesmo. O least connections olha quantas conexões o balanceador tem abertas com cada servidor e escolhe o que tem menos. Ele não sabe por que um servidor está com mais conexões, mas não precisa: servidor lento segura conexão por mais tempo, então acumula, então para de receber.

{{< lb lab="simulador" nivel="algoritmos" titulo="Round robin, aleatório e least connections com um servidor lento" >}}

O `srv-4` trabalha a 35% da velocidade dos outros. Com round robin ele recebe a mesma quantidade de requisições que todos, não dá conta, e a fila dele cresce sem parar. O total de capacidade seria suficiente, mas o p99 vai para vários segundos porque um quarto das requisições cai na fila errada. Troque para least connections: o `srv-4` passa a receber bem menos, a fila some, os erros acabam e o p99 cai de mais de dez segundos para a casa dos cinco. Não cai mais que isso porque o que sobra é o tempo que o próprio `srv-4` leva para processar as requisições que ainda recebe. Contar conexões não resolve um servidor lento; só manda menos para ele. Desmarque o servidor lento e os três algoritmos ficam parecidos, que é exatamente o caso em que o round robin funciona.

O capítulo sobre balanceamento dentro do data center do livro *Site Reliability Engineering*, do Google, escrito por Alejandro Forero Cuervo, conta que o round robin simples foi por muitos anos a abordagem mais comum lá dentro, e que podia deixar o backend mais carregado com até o dobro da CPU do menos carregado. O ambiente real raramente é o caso fácil. Servidores dividem hardware com outros processos, pausam para coleta de lixo, ficam com cache frio depois de um deploy. Requisições têm custos que variam em ordens de grandeza: uma busca de produto e um relatório de vendas chegam pelo mesmo endpoint.

### Pesos {#pesos}

Quando os servidores são diferentes de propósito, máquinas novas ao lado de antigas, o administrador declara pesos. O weighted round robin manda para cada servidor uma fração proporcional ao seu peso.

O jeito ingênuo de fazer isso, repetir cada servidor na lista tantas vezes quanto o peso, produz rajadas: com pesos 5, 1 e 1, o primeiro recebe cinco requisições seguidas. O nginx usa desde a versão 1.3.0, de 2012, um algoritmo chamado smooth weighted round robin, de Maxim Dounin, que intercala os servidores:

{{< lb lab="wrr" titulo="Smooth weighted round robin, passo a passo" >}}

A cada passo, todo servidor soma o próprio peso ao seu contador, o de contador maior é escolhido, e o escolhido subtrai a soma de todos os pesos. Com 5, 1 e 1 sai `a a b a c a a`, a mesma proporção sem rajada. Troque os pesos no campo e confira que a sequência sempre se repete depois de tantos passos quanto a soma dos pesos.

{{< lb lab="simulador" nivel="pesos" titulo="Pesos com servidores de capacidades diferentes" >}}

Aqui o `srv-1` atende seis requisições ao mesmo tempo e os outros dois atendem duas. Com round robin, os pequenos recebem um terço do tráfego cada e saturam enquanto o grande sobra. Com weighted round robin e pesos 3, 1 e 1, a distribuição acompanha a capacidade. Mexa nos pesos de cada servidor no painel abaixo do simulador e veja o que acontece quando eles não correspondem à realidade. O least connections chega perto do resultado certo sem precisar de peso nenhum, o que é um bom argumento para não configurar pesos à mão quando se pode medir.

### Least time e EWMA {#ewma}

Contar conexões é uma aproximação da carga. Medir o tempo de resposta é outra, mais direta. O NGINX Plus tinha a diretiva `least_time` desde 2015, e o nginx livre a ganhou em 2026. O Finagle, a biblioteca de RPC do Twitter, e depois o Linkerd, popularizaram uma variante chamada peak EWMA: uma média móvel exponencial da latência de cada servidor que sobe imediatamente quando aparece um pico e desce devagar, multiplicada pelo número de requisições pendentes.

Num [teste publicado em 2016](https://linkerd.io/2016/03/16/beyond-round-robin-load-balancing-for-latency/), a equipe do Linkerd deixou um de onze servidores com 2 segundos de latência por 30 segundos e, com timeout de 1 segundo, chegou a cerca de 95% de sucesso com round robin, 99% com least loaded e 99,9% com peak EWMA. A diferença está na cauda: o EWMA percebe um servidor que começou a demorar antes que ele acumule conexões.

### Duas escolhas {#p2c}

Existe um resultado de probabilidade que mudou a forma de pensar balanceamento. Jogue *n* bolas em *n* caixas, cada bola numa caixa sorteada. A caixa mais cheia termina com algo da ordem de ln *n* / ln ln *n* bolas. Agora sorteie duas caixas para cada bola e ponha a bola na mais vazia das duas. A caixa mais cheia passa a ter ln ln *n* / ln 2 mais uma constante pequena. As fórmulas descrevem o comportamento para *n* muito grande, e o termo que elas escondem ainda pesa num número como um milhão. Num sorteio de verdade com um milhão de caixas, a mais cheia fica com oito ou nove bolas no primeiro caso e com quatro no segundo.

O resultado é de Yossi Azar, Andrei Broder, Anna Karlin e Eli Upfal, num artigo de 1994 chamado "Balanced allocations", e foi o tema da tese de doutorado de Michael Mitzenmacher, de 1996, que deu o nome "power of two choices".

{{< lb lab="bolas" titulo="Bolas em caixas: sorteio simples contra melhor de dois" >}}

O salto de uma escolha para duas é enorme, e de duas para três é pequeno. Por isso, quando um balanceador oferece sorteio com escolha, o padrão quase sempre é exatamente dois, e no Finagle isso é o comportamento padrão: o `random two least_conn` do nginx, o `balance random` do HAProxy, o least request do Envoy quando os pesos são iguais, o distribuidor padrão do Finagle, o `twos` do IPVS.

A pergunta que sobra é por que não escolher sempre o menos carregado de todos, se isso é possível. A resposta aparece quando a informação de carga chega atrasada, o que é a regra e não a exceção: com vários balanceadores, cada um só conhece as conexões que ele mesmo abriu, e quando a carga vem de relatórios dos servidores (uso de CPU, tamanho de fila), ela chega em intervalos. Se todos enxergam o mesmo servidor como o mais vazio, todos mandam para ele até o próximo relatório, e ele deixa de ser o mais vazio no instante seguinte. O próprio Mitzenmacher estudou esse efeito num artigo de 2000, "How useful is old information?", e Marc Brooker mostrou o mesmo numa [simulação de 2012](https://brooker.co.za/blog/2012/01/17/two-random.html): com a informação de carga atrasada, escolher sempre o melhor piora, e o melhor de dois fica na frente numa faixa larga de atrasos.

{{< lb lab="simulador" nivel="p2c" titulo="Vários balanceadores com informação atrasada" >}}

Aqui três balanceadores decidem por relatórios de carga que os servidores mandam a cada segundo. Com least connections, as bolinhas roxas se acumulam em ondas: um servidor fica cheio, depois outro, enquanto os demais esperam. O p99 fica pior até que o do sorteio simples. Com power of two choices, as decisões se espalham e as ondas diminuem. Ponha o intervalo dos relatórios em zero e o least connections volta a ser o melhor dos três. É por isso que a escolha certa de algoritmo depende da topologia, e não só da carga.

## Hash, afinidade e cache {#hash}

Até aqui o balanceador escolhia sem olhar a requisição. Às vezes faz diferença que o mesmo cliente caia no mesmo servidor: uma sessão guardada em memória, um carrinho, um cache local quente com os dados daquele usuário. É a afinidade de sessão, ou sticky session.

O jeito mais confiável é um cookie, porque ele acompanha o cliente e não o endereço dele. O HAProxy faz persistência por cookie desde a primeira versão. A 1.1, de 2002, passou a inserir um cookie próprio, e em 2004 veio o modo de prefixar um cookie existente. Hoje são três variações: inserir um cookie com o identificador do servidor, reescrever um cookie que a aplicação já manda, ou prefixar o valor de um cookie existente. O jeito mais simples é o hash do IP do cliente. O `ip_hash` do nginx, por exemplo, usa os três primeiros octetos do endereço IPv4, então uma rede /24 inteira cai no mesmo servidor.

O hash de IP tem dois problemas modernos. O primeiro é o CGNAT: operadoras colocam milhares de clientes atrás de poucos endereços públicos (a faixa `100.64.0.0/10` foi reservada para isso na [RFC 6598](https://www.rfc-editor.org/rfc/rfc6598)), e todos esses clientes caem no mesmo servidor. O segundo é o IPv6 com endereços temporários, que mudam periodicamente pela [RFC 8981](https://www.rfc-editor.org/rfc/rfc8981), e com eles muda o servidor.

O problema mais interessante é outro: o que acontece quando a quantidade de servidores muda.

{{< lb lab="hash" titulo="O que muda quando um servidor entra ou sai" >}}

Com o módulo, `hash(chave) % N`, passe de 4 para 5 servidores: cerca de 80% das chaves mudam de lugar, quando o mínimo necessário é 20%. Em geral, de N para N+1 mudam N/(N+1) das chaves. Para um cache, isso é o mesmo que apagar quase tudo. O hash consistente, publicado por David Karger e colegas do MIT em 1997 (dois deles fundariam a Akamai), põe servidores e chaves num círculo, e cada chave fica com o primeiro servidor no sentido horário. Quando um servidor entra, só as chaves do trecho dele mudam.

Com um ponto por servidor, a carga sai muito desigual, porque os trechos do círculo têm tamanhos aleatórios. Ponha o controle de pontos virtuais em 1 e depois em 200 para ver o efeito. O ring hash do Envoy, por exemplo, usa no mínimo 1.024 pontos no anel.

Os outros métodos do quadro resolvem o mesmo problema de jeitos diferentes:

- **Rendezvous, ou HRW**, de David Thaler e Chinya Ravishankar, de 1996. Cada chave calcula uma nota para cada servidor e fica com a maior. Move o mínimo possível e distribui bem, ao custo de calcular N hashes por consulta. O GLB do GitHub usa uma variação dele.
- **Jump hash**, de John Lamping e Eric Veach, do Google, de 2014. É um laço de cinco linhas, não usa memória e distribui quase perfeitamente. A restrição é que os servidores são números de 0 a N−1, então só dá para tirar o último. Tire o `srv-2` com ele e veja a vantagem desaparecer.
- **Maglev**, do artigo do Google de 2016. Cada servidor preenche uma tabela de tamanho primo seguindo sua própria permutação, alternando com os outros. A consulta é uma leitura na tabela. O Envoy usa 65.537 posições por padrão.

Hash consistente resolve a estabilidade, mas não a carga. Se uma chave é muito popular, o servidor dela sofre sozinho. Vahab Mirrokni, Mikkel Thorup e Morteza Zadimoghaddam publicaram em 2016 o [consistent hashing with bounded loads](https://arxiv.org/abs/1608.01350): nenhum servidor pode passar de um fator da média, e o excedente vai para o próximo do anel. O Vimeo implementou isso no HAProxy, onde virou a opção `hash-balance-factor` na versão 1.7, e o blog do Google Research relatou que a banda do cache deles caiu quase oito vezes.

{{< lb lab="simulador" nivel="hash" titulo="Hash e cache local nos servidores" >}}

Aqui cada servidor tem um cache local de 14 entradas, e cada cliente tem dados que ficam nesse cache. Um acerto de cache custa 30% do tempo normal, uma falta custa 150%. Com round robin, cada cliente passa por todos os servidores e o cache vive frio: a taxa de acerto fica perto de 30% e aparece fila. Com hash do IP ou hash consistente, cada servidor vê só os seus clientes, a taxa de acerto chega perto de 90% e a fila some. Agora passe de 4 para 5 servidores com o controle e compare o aviso de quantos clientes trocaram de destino: com o módulo, perto de 80%; com o anel, perto de 20%, que é o mínimo possível.

## Saúde: health check, retry e drenagem {#saude}

Um balanceador precisa tirar de rotação o servidor que parou de responder. Há duas formas de descobrir isso.

O **health check ativo** manda uma requisição de teste a cada intervalo: abrir uma conexão TCP, pedir uma URL, rodar um script. Depois de um número de falhas seguidas, o servidor sai. Depois de um número de sucessos, volta. O **health check passivo** observa o tráfego real: se as requisições para um servidor começam a dar erro ou timeout, ele é ejetado por um tempo. O Envoy chama o segundo de outlier detection, e os padrões dele são ejetar depois de 5 erros 5xx seguidos, por 30 segundos vezes o número de vezes que o servidor já foi ejetado, contando a atual, até um teto de 300 segundos, nunca mais que 10% dos servidores de uma vez. O nginx livre só tem a versão passiva: com os padrões, uma falha tira o servidor por 10 segundos.

Nenhum dos dois evita todo erro. Entre o servidor cair e o balanceador perceber há uma janela, e toda requisição enviada para ele nessa janela espera o timeout.

{{< lb lab="simulador" nivel="saude" titulo="Desligue um servidor" >}}

Clique num servidor para desligá-lo. Sem health check, o balanceador continua mandando um quarto das requisições para ele, e cada uma fica pendurada até o timeout de 1,5 segundo. Ligue o health check e repita: os erros continuam por alguns segundos, até as três checagens falharem, e então o servidor some da rotação. Diminua o intervalo e o número de falhas para encurtar a janela, sabendo que o custo é tirar de rotação um servidor que só teve um soluço. O least connections, aliás, ajuda mesmo sem health check: as requisições penduradas contam como conexões abertas, e o servidor morto para de ser escolhido rápido. É um efeito colateral, não um mecanismo de saúde.

### Retry, timeout e orçamento {#retry}

O passo seguinte é tentar de novo em outro servidor quando uma requisição falha. É o que transforma a janela de erro do health check em latência extra, em vez de erro para o usuário. O perigo é o mesmo mecanismo amplificar uma falha: se o sistema está lento por excesso de carga, cada retry é mais carga. Com três camadas de serviço fazendo três tentativas cada, uma requisição do usuário pode virar 27 no fundo da pilha.

A resposta da indústria foi o orçamento de retry. O Envoy tem um orçamento de retry opcional: quando ligado, os padrões permitem retries até 20% das requisições ativas, com um mínimo de 3 simultâneos. Sem ele, vale o limite fixo do disjuntor. O Finagle permite cerca de 20% do total mais 10 por segundo. Os disjuntores do Envoy (circuit breakers) seguem a mesma ideia com limites fixos por cluster: 1.024 conexões, 1.024 requisições pendentes, 1.024 requisições ativas e 3 retries simultâneos, por padrão.

No outro extremo está a requisição duplicada de propósito. Jeff Dean e Luiz André Barroso mostraram em [The Tail at Scale](https://www.barroso.org/publications/TheTailAtScale.pdf), de 2013, que mandar uma segunda cópia da requisição para outro servidor depois de um pequeno atraso derrubou o p99,9 de um teste que lia mil chaves espalhadas por cem servidores do BigTable de 1.800 ms para 74 ms, com apenas 2% a mais de requisições. Funciona porque muitas vezes a lentidão não vem da requisição em si, e sim de interferência no servidor: fila, outros processos, coleta de lixo.

### Entrar e sair sem perder requisição {#drenagem}

Servidor novo também é problema. Ele entra com cache frio, JIT não aquecido e pool de conexões vazio, e o least connections manda para ele uma avalanche, porque ele tem zero conexões. O slow start resolve isso aumentando o peso aos poucos: o `slowstart` do HAProxy, o `slow_start` do NGINX Plus e o do Envoy fazem o mesmo. Cada um tem suas condições: no HAProxy e no NGINX Plus ele vale para o servidor que volta depois de ser marcado como fora, e não para os que já estão na configuração quando o balanceador sobe.

Servidor saindo precisa de drenagem: parar de receber conexões novas, terminar as que estão em andamento e só então desligar. O Application Load Balancer da AWS espera até 300 segundos por padrão para as requisições em andamento terminarem antes de concluir a remoção de um alvo. O Kubernetes dá 30 segundos de prazo para um pod encerrar, e esse prazo começa a contar antes do hook `preStop`. Como a remoção do pod dos endpoints e o sinal de término acontecem em paralelo, o padrão comum é um `preStop` com uma pequena espera, para o pod continuar atendendo enquanto o resto do cluster fica sabendo que ele saiu.

## L4 e L7: o que o balanceador enxerga {#camadas}

A distinção mais útil entre balanceadores é a camada em que eles decidem. Um balanceador de camada 4 olha endereços e portas: a 5-tupla do pacote (protocolo, IP e porta de origem, IP e porta de destino). Ele decide uma vez, no primeiro pacote da conexão, e daí em diante só encaminha. Um balanceador de camada 7 termina a conexão do cliente, lê a requisição HTTP (ou gRPC, ou o protocolo que for) e abre outra conexão até o servidor. Ele decide a cada requisição e pode usar qualquer coisa que esteja nela: caminho, cabeçalho, cookie, método.

{{< svg src="camadas.svg" caption="Na camada 4 a conexão atravessa o balanceador. Na camada 7 são duas conexões, e o balanceador fica no meio de cada requisição." >}}

O que muda na prática é o que acontece com o pacote. Siga um pacote em cada modo:

{{< lb lab="camadas" titulo="O caminho de um pacote, salto a salto" >}}

- **NAT completo.** O balanceador traduz origem e destino, e a resposta precisa voltar por ele. É o modo mais fácil de implantar, porque não exige nada dos servidores, e o mais caro, porque toda a banda de saída passa pelo balanceador. O servidor não vê o IP do cliente.
- **DSR (direct server return).** O balanceador troca só o endereço MAC, e o servidor responde direto ao cliente usando o VIP como origem. O VIP fica configurado na interface de loopback do servidor, que é instruído a não responder ARP por ele. Exige que balanceador e servidores estejam no mesmo segmento de camada 2. Em páginas e mídia, a resposta costuma ser muito maior que a requisição, então tirar a volta do balanceador muda a conta de capacidade inteira.
- **Túnel.** O pacote original vai encapsulado em outro, com IP-in-IP ([RFC 2003](https://www.rfc-editor.org/rfc/rfc2003)), GRE ou GUE, e o servidor desembrulha e responde direto, como no DSR, mas sem a restrição de rede. É o que fazem o Maglev, o Katran e o Unimog.
- **L7.** Duas conexões, dois handshakes TLS se houver criptografia nos dois lados, e todo o conteúdo passando pela memória do proxy. É o modo mais caro por requisição e o único que permite rotear por URL, reescrever cabeçalho, comprimir, guardar em cache e tentar de novo em outro servidor.

Existe ainda uma variante chamada FULLNAT, criada no Taobao, da Alibaba, num fork do LVS que nunca entrou no kernel oficial: tradução completa com os servidores em outra rede. Para devolver o IP do cliente, um módulo de kernel no servidor, o TOA, lê o endereço original numa opção TCP que o balanceador acrescenta.

### Quem é o cliente {#cliente}

Quando o balanceador termina a conexão ou faz NAT, o servidor vê o endereço do balanceador. As formas de devolver a informação:

- **`X-Forwarded-For` e `X-Forwarded-Proto`.** Cabeçalhos HTTP que cada proxy completa com o endereço de quem falou com ele. Nunca foram padronizados, mas são o padrão de fato. A [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239), de 2014, definiu o cabeçalho `Forwarded`, com `for`, `by`, `host` e `proto`, para substituí-los, sem que os antigos tenham saído de uso. Uma regra vale para todos: o servidor só pode confiar na parte do cabeçalho que foi escrita por proxies dele. O resto o cliente pode inventar.
- **PROXY protocol.** Uma especificação de Willy Tarreau, de 2010, que manda os endereços originais antes dos dados da conexão, sem depender de HTTP. A versão 1 é uma linha de texto. A versão 2, binária, começa com uma assinatura de 12 bytes (`\r\n\r\n\0\r\nQUIT\n`) escolhida para nunca ser confundida com o começo de uma conexão HTTP, TLS, SMTP ou FTP. Funciona em qualquer protocolo sobre TCP, e é o que balanceadores L4 de nuvem oferecem quando não podem fazer DSR.
- **DSR e túnel**, que preservam o pacote original e com ele o endereço.

### TLS {#tls}

Um balanceador pode tratar TLS de três jeitos. Em **passthrough** ele não decifra nada e repassa a conexão, mas ainda consegue rotear pelo nome do servidor que o cliente pede em claro no início do handshake, o SNI, descrito hoje na [RFC 6066](https://www.rfc-editor.org/rfc/rfc6066). Em **terminação** ele decifra, decide e manda em texto claro para o servidor. Em **re-criptografia** ele decifra, decide e abre uma nova conexão TLS com o servidor, que é o que se exige quando a rede interna também precisa ser cifrada.

Três detalhes de TLS afetam balanceamento:

- **Retomada de sessão.** Um cliente que volta pode pular parte do handshake apresentando um ticket. Se cada instância do balanceador tiver uma chave diferente, o ticket só vale na instância que o emitiu. Por isso HAProxy e nginx aceitam um arquivo de chaves compartilhado, que precisa ser trocado periodicamente; a documentação do HAProxy sugere algo como a cada 12 horas, para não comprometer o sigilo das conexões antigas.
- **0-RTT.** O TLS 1.3 ([RFC 9846](https://www.rfc-editor.org/rfc/rfc9846), que em julho de 2026 substituiu a RFC 8446) permite mandar dados no primeiro pacote de uma retomada, sem garantia contra repetição. Um balanceador que aceita early data precisa repassar só requisições que podem ser repetidas sem efeito, ou repassá-las marcadas com o cabeçalho `Early-Data: 1` e deixar o servidor decidir. A [RFC 8470](https://www.rfc-editor.org/rfc/rfc8470) criou esse cabeçalho e o status 425 (Too Early) para recusar as outras.
- **Encrypted Client Hello.** O ECH virou a [RFC 9849](https://www.rfc-editor.org/rfc/rfc9849) em março de 2026. Com ele, o SNI real vai cifrado, e o que aparece em claro é o nome público do servidor que recebe a conexão. Um balanceador em passthrough que roteava pelo SNI deixa de enxergar o destino real, a menos que ele mesmo seja esse servidor de entrada e tenha a chave. O nginx 1.29.4 e o HAProxy 3.3 já trazem suporte, o do HAProxy ainda experimental, os dois só no modo em que eles mesmos terminam o TLS e os dois dependendo de um OpenSSL com ECH, que chegou na versão 4.0. Rotear em passthrough pelo nome cifrado, sem terminar a conexão, ainda não está em nenhum deles.

### HTTP/2, gRPC e conexões longas {#http2}

O HTTP/1.1 sempre teve conexões persistentes. A RFC de 1999 recomendava no máximo duas conexões por servidor, e os navegadores hoje abrem até seis. Com várias conexões curtas, um balanceador L4 que decide por conexão distribui razoavelmente bem.

O HTTP/2 ([RFC 9113](https://www.rfc-editor.org/rfc/rfc9113)) muda isso. A recomendação passa a ser uma conexão só por destino, com todas as requisições multiplexadas como streams dentro dela. O gRPC usa HTTP/2 e mantém essa conexão aberta por horas. Para um balanceador L4, cada cliente vira uma conexão, e a carga do servidor passa a ser a soma dos clientes que caíram nele quando conectaram.

{{< lb lab="h2" titulo="Três clientes gRPC atrás de um balanceador L4 e de um L7" >}}

Escale o serviço com o balanceador L4: o servidor novo não recebe nada até algum cliente reconectar. Troque para L7 e a carga se divide por requisição. As saídas conhecidas para gRPC são um proxy L7 na frente (Envoy, Linkerd, um service mesh), balanceamento no próprio cliente, que conhece todos os servidores e escolhe a cada chamada, ou um limite de idade nas conexões do lado do servidor (`max_connection_age`) para forçar reconexões periódicas.

O mesmo mecanismo virou vetor de ataque em 2023. No HTTP/2 Rapid Reset (CVE-2023-44487), o atacante abre e cancela streams em sequência, sem esperar resposta, dentro de cada conexão, e com isso uma botnet pequena gera um volume enorme de requisições. O Google relatou um pico de 398 milhões de requisições por segundo, a Cloudflare mais de 201 milhões e a AWS mais de 155 milhões, entre agosto e outubro daquele ano. Quem absorveu foram justamente os proxies L7 na borda.

### QUIC e HTTP/3 {#quic}

O QUIC ([RFC 9000](https://www.rfc-editor.org/rfc/rfc9000), de 2021) roda sobre UDP e identifica a conexão por um connection ID, não pela 5-tupla. É o que deixa um celular trocar de Wi-Fi para 4G sem perder a conexão, e quebra todo balanceador que roteia por endereço e porta: o mesmo fluxo chega com outra origem e vai parar em outro servidor, que não tem o estado da conexão. A própria RFC admite o problema. Ela tem uma seção sobre balanceadores simples, que roteiam por endereço e porta, e sugere que o servidor desative a migração quando não puder garantir a continuidade. Em outra parte, prevê que servidor e balanceador combinem uma codificação no connection ID que o balanceador consiga ler.

Padronizar essa codificação é o trabalho do draft [QUIC-LB](https://datatracker.ietf.org/doc/draft-ietf-quic-load-balancers/), de Martin Duke, Nick Banks e Christian Huitema. Em novembro de 2026 ele estava na revisão 22, ainda sem virar RFC. O cronograma original do grupo previa entregá-lo em 2021.

### Portas efêmeras e TIME_WAIT {#portas}

Um proxy L7 abre conexões até os servidores, e cada conexão de saída precisa de uma porta de origem. Para um mesmo par de IP de origem e destino:porta, existem só as portas da faixa efêmera, que no Linux vai de 32768 a 60999, ou seja, 28.232 portas. Quem fecha a conexão primeiro deixa o par em TIME_WAIT, que no Linux dura 60 segundos fixos. A conta é dura:

{{< lb lab="portas" titulo="Quantas conexões novas por segundo um proxy consegue abrir" >}}

Com um IP de origem e quatro servidores, um proxy sem keep-alive abre menos de 2 mil conexões novas por segundo antes de esgotar as portas. Ponha 100 requisições por conexão e a conta muda de escala, que é o motivo de todo proxy moderno manter pools de conexões abertas com os servidores. As outras saídas são mais IPs de origem no proxy, mais servidores, ou o `tcp_tw_reuse`, que no Linux atual vem ligado só para loopback, e cuja documentação recomenda não mexer sem saber o que está fazendo. O `tcp_tw_recycle`, que aparecia em muito tutorial antigo e quebrava clientes atrás de NAT, foi removido no Linux 4.12.

A mesma lógica vale para a tabela de conntrack de quem faz NAT em L4: cada conexão ocupa uma entrada, a tabela tem tamanho máximo, e uma conexão TCP estabelecida e esquecida fica nela por cinco dias com os padrões do kernel.

## A escala dos hyperscalers {#hyperscalers}

{{< ilustra src="anycast.webp" alt="Mapa-múndi feito de pontos com sete portais espalhados pelos continentes, cada um recebendo arcos curtos das cidades próximas" >}}

A partir de meados da década de 2000, as maiores empresas de internet chegaram a uma conclusão parecida: o par de caixas no ponto de entrada não escala, não tolera falhas bem e custa caro. A Microsoft escreveu isso com números no artigo do [Ananta](https://conferences.sigcomm.org/sigcomm/2013/papers/sigcomm/p207.pdf), de 2013: no Azure, os balanceadores de hardware respondiam por 37% de todos os incidentes em produção. O Ananta passou a balancear em software, com mais de 1 Tbit/s agregado, e pôs parte do trabalho nos próprios servidores, de modo que mais de 80% do tráfego balanceado nem passava pelo balanceador.

O desenho que se firmou tem camadas:

{{< svg src="hyperscale.svg" caption="O caminho de uma requisição numa borda moderna: anycast, ECMP, balanceador L4 em software, proxy L7 e o serviço." >}}

1. **Anycast.** O mesmo endereço IP é anunciado por BGP de vários lugares do mundo ([RFC 4786](https://www.rfc-editor.org/rfc/rfc4786)), e a rede de cada usuário entrega o pacote no ponto mais próximo segundo o roteamento. É o primeiro nível de balanceamento, entre regiões.
2. **ECMP.** Dentro do data center, o roteador tem vários caminhos de custo igual para o VIP, um para cada instância do balanceador, e escolhe por um hash da 5-tupla. Todos os pacotes de uma conexão vão para a mesma instância. O problema, descrito na [RFC 2992](https://www.rfc-editor.org/rfc/rfc2992) já em 2000, é que quando uma instância entra ou sai o hash muda e conexões mudam de instância no meio do caminho.
3. **Balanceador L4 em software.** Várias instâncias iguais, sem par ativo-passivo, cada uma escolhendo o servidor por hash consistente da 5-tupla. Como todas usam a mesma função, qualquer uma tende a escolher o mesmo servidor para a mesma conexão, e o rehash do ECMP quase nunca quebra nada. Quebra quando a troca de instância coincide com uma mudança na lista de servidores, e por isso o Maglev guarda também uma tabela de conexões e usa um hash que muda pouco quando a frota muda. O tráfego segue para o servidor encapsulado, e a resposta volta direto.
4. **Proxy L7**, que termina TLS e HTTP e encaminha para os serviços.

O [Maglev](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud), do Google, atende o tráfego da empresa desde 2008 e foi descrito num artigo de 2016. Uma máquina satura um link de 10 Gbit/s com pacotes pequenos, porque o caminho dos pacotes passa ao largo do kernel, o que multiplicou a vazão por mais de cinco. O hash do Maglev, explicado na seção de [hash](#hash), foi desenhado para isso: distribuição quase perfeita e pouca mudança quando a frota muda. No ano seguinte ao Ananta, a Microsoft publicou o Duet, que usa os próprios switches do data center como balanceador e o software só como reserva.

Depois vieram as versões abertas:

- **[Katran](https://engineering.fb.com/2018/05/22/open-source/open-sourcing-katran-a-scalable-network-load-balancer/)**, do Facebook, aberto em maio de 2018. Substituiu uma primeira geração feita com IPVS. Roda em XDP, usa uma variação do Maglev com pesos, encapsula em IP-in-IP e só funciona em DSR.
- **[GLB Director](https://github.blog/2018-08-08-glb-director-open-source-load-balancer/)**, do GitHub, aberto em agosto de 2018. Usa DPDK e rendezvous hashing com um servidor primário e um secundário, para que conexões em andamento sobrevivam à troca de servidor.
- **[Unimog](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/)**, da Cloudflare, de 2020. Transforma cada servidor da borda num balanceador, também em XDP, e gasta menos de 1% de CPU.

O XDP, que aparece no Katran e no Unimog, entrou no Linux 4.8, em 2016. É um ponto de execução de programas eBPF dentro do driver da placa de rede, antes de o kernel alocar estruturas para o pacote. Os autores do XDP fazem questão de dizer que não é kernel bypass: é um caminho rápido dentro do próprio kernel. É o que permitiu fazer balanceamento L4 perto da velocidade do DPDK sem tirar a placa do sistema operacional.

Do lado L7, cada empresa construiu o seu: o GFE do Google, que termina TLS e protege contra ataques antes de entregar a requisição a qualquer serviço interno; o Proxygen, do Facebook, aberto em 2014; o Zuul, da Netflix, aberto em 2013 e reescrito em 2016 para I/O não bloqueante. Na AWS, o Network Load Balancer e o NAT Gateway rodam sobre uma plataforma interna chamada Hyperplane, segundo a própria AWS.

## O balanceador como serviço de nuvem {#nuvem}

Em maio de 2009 a AWS lançou o Elastic Load Balancing junto com o CloudWatch e o Auto Scaling. A combinação é o ponto: o balanceador deixou de ser um equipamento comprado para durar cinco anos e virou um recurso que acompanha uma frota que cresce e encolhe sozinha. O que se paga é o uso.

A AWS tem hoje cinco tipos. Os quatro primeiros resumem a separação entre camadas, e o quinto, de novembro de 2026, mostra para onde o mercado foi:

- **Classic Load Balancer**, o ELB original de 2009, que fazia L4 e L7 ao mesmo tempo. Ganhou o nome de "Classic" quando o ALB foi lançado.
- **Application Load Balancer**, de agosto de 2016, L7: roteia por caminho, host e cabeçalho, termina TLS e fala HTTP/2 e gRPC.
- **Network Load Balancer**, de setembro de 2017, L4: preserva o IP de origem, aguenta milhões de requisições por segundo e tem IP fixo por zona.
- **Gateway Load Balancer**, de novembro de 2020, para pôr firewalls e appliances de inspeção no caminho do tráfego de forma transparente.
- **ELB for Envoy**, de novembro de 2026, que roda Envoy gerenciado pela AWS e aceita a configuração e o plano de controle do cliente. É o proxy da [próxima seção](#cloud-native) virando produto de prateleira.

O modelo de preço mostra o que custa caro em cada camada. Em us-east-1, em novembro de 2026, um ALB custava US$ 0,0225 por hora mais US$ 0,008 por LCU-hora. Uma LCU vale 25 conexões novas por segundo, 3 mil conexões ativas por minuto, 1 GB por hora de tráfego ou mil avaliações de regra por segundo, e a AWS cobra pela dimensão em que você gastar mais LCUs. No NLB, a unidade equivalente vale 800 conexões novas por segundo e 100 mil ativas em TCP, mas só 50 conexões novas por segundo se o NLB terminar TLS. A conta reflete o custo real: aceitar conexão e fazer handshake TLS é o trabalho pesado.

O Google Cloud expõe por baixo o que foi descrito nos artigos. Segundo a documentação, os balanceadores passthrough usam Maglev e Andromeda, a virtualização de rede do Google, e os balanceadores L7 globais usam o GFE, hoje numa versão baseada em Envoy, com um único IP anycast para o mundo inteiro. O Azure separa da mesma forma o Load Balancer, em L4, o Application Gateway, em L7 regional, e o Front Door, em L7 global. Cloudflare, Akamai e Fastly vendem balanceamento global como parte da CDN, com health checks feitos de vários pontos do mundo e decisão por DNS ou no próprio proxy.

No Brasil, a Magalu Cloud oferece balanceador L4 nas regiões br-se1 e br-ne1, mas em novembro de 2026 a documentação ainda dizia que o uso em produção só era suportado integrado ao serviço de Kubernetes.

## Cloud native: proxies programáveis {#cloud-native}

Com os microsserviços, o balanceador desceu do ponto de entrada do data center para o meio da aplicação. Martin Fowler e James Lewis publicaram em março de 2014 o artigo que definiu e popularizou o estilo, o Kubernetes 1.0 saiu em julho de 2015, e de repente cada serviço tinha dezenas de réplicas que mudavam de endereço a cada deploy, chamando outros serviços que também mudavam. Arquivo de configuração com lista de servidores e reload a cada mudança não acompanhava.

O [Envoy](https://www.envoyproxy.io/docs/envoy/latest/intro/what_is_envoy), escrito por Matt Klein na Lyft e aberto em setembro de 2016, foi desenhado para isso. Ele não lê a lista de servidores de um arquivo: recebe tudo de um plano de controle por uma API de streaming, o xDS, e aplica sem reiniciar nem derrubar conexões. Clusters, rotas, listeners, endpoints e certificados mudam em tempo real. Entrou na CNCF em 2017 e foi o terceiro projeto a se graduar, em novembro de 2018, depois do Kubernetes e do Prometheus. Em 2017 Klein publicou um texto que virou referência, [Introduction to modern network load balancing and proxying](http://web.archive.org/web/20180116071553/https://blog.envoyproxy.io/introduction-to-modern-network-load-balancing-and-proxying-a57f6ff80236), que resume a separação entre plano de dados e plano de controle que ele tinha proposto meses antes e que a indústria adotou.

A separação mudou o mercado. O Envoy virou o plano de dados de produtos de outras empresas: o Istio, o Envoy Gateway, o Contour, a borda do Google Cloud, vários API gateways. Em volta dele surgiram alternativas com outras prioridades:

- **Traefik**, em Go, que descobre rotas a partir de labels do Docker e de recursos do Kubernetes.
- **Caddy**, em Go, conhecido por obter e renovar certificados TLS sozinho.
- **[Pingora](https://blog.cloudflare.com/how-we-built-pingora-the-proxy-that-connects-cloudflare-to-the-internet/)**, da Cloudflare, em Rust. Substituiu o proxy baseado em nginx da empresa e, segundo o post de 2022, gasta cerca de 70% menos CPU e 67% menos memória com a mesma carga, em parte porque reaproveita conexões com as origens entre todas as threads (o reuso de conexões de um cliente grande foi de 87,1% para 99,92%). Foi aberto em 2024 como framework: não é um proxy pronto, é uma biblioteca para escrever um.

### Service mesh: o balanceador ao lado de cada serviço {#mesh}

O passo seguinte foi pôr um proxy junto de cada instância do serviço. Num service mesh, toda chamada entre serviços passa por um proxy local que conhece todas as réplicas do destino e escolhe uma por requisição. É balanceamento do lado do cliente, com o algoritmo, o retry, o timeout, o mTLS e as métricas fora do código da aplicação. O Linkerd usa peak EWMA para HTTP e gRPC. O Istio usava um Envoy em cada pod e, desde a versão 1.24, de novembro de 2024, tem como estável o modo ambient, com um proxy L4 por nó, o ztunnel, e um proxy L7 opcional, o waypoint, por namespace ou por serviço. O gRPC tem ainda o modo proxyless, em que a própria biblioteca do cliente fala xDS com o plano de controle e escolhe o servidor sem proxy nenhum no caminho.

É a mesma ideia do Ananta, de pôr o trabalho nos servidores, aplicada à camada 7.

## Kubernetes: Service e kube-proxy {#kubernetes}

{{< ilustra src="porto.webp" alt="Um porto de contêineres visto de cima, com uma guarita na entrada direcionando caminhões para faixas que levam a docas diferentes, uma faixa larga e outra estreita" >}}

No Kubernetes, o balanceamento básico é um objeto: o Service. Ele seleciona pods por labels e ganha um IP virtual estável, o ClusterIP. Os tipos são poucos: `ClusterIP`, acessível dentro do cluster; `NodePort`, que abre a mesma porta em todos os nós; `LoadBalancer`, que pede ao provedor de nuvem um balanceador externo apontando para essas portas; e `ExternalName`, que é só um CNAME. Um Service sem ClusterIP, o headless, não balanceia nada: o DNS do cluster devolve os IPs dos pods diretamente.

A lista de pods prontos de cada Service fica em objetos EndpointSlice, estáveis desde a versão 1.21, que substituíram o antigo objeto Endpoints (deprecado na 1.33) porque um Service com milhares de pods gerava um objeto gigante, reenviado inteiro a cada mudança.

Quem transforma isso em encaminhamento de pacotes é o kube-proxy, que roda em cada nó e programa o kernel. Nenhum pacote passa por ele: ele só escreve regras. Ao longo do tempo, no Linux, ele teve quatro modos:

{{< lb lab="kubeproxy" titulo="As regras que o kube-proxy escreve para um Service" >}}

- **userspace**, o original, em que o kube-proxy era de fato um proxy. Removido na 1.26.
- **iptables**, o padrão por muitos anos. Cada Service vira uma cadeia, e a escolha do pod é uma sequência de regras com probabilidade: 1/n na primeira, 1/(n−1) do que sobrou na segunda, até a última, que pega o resto. No quadro, os nomes das cadeias são calculados como o kube-proxy calcula: SHA-256 de `namespace/nome:porta` mais o protocolo (nas cadeias de cada pod, mais o endereço do pod), em base32, cortado em 16 caracteres. A busca é linear no número de Services. Até a 1.27, a cada mudança o kube-proxy reescrevia o conjunto inteiro, o que em clusters muito grandes chegava a ocupar uma CPU o tempo todo; desde a 1.28 ele só reescreve o que mudou.
- **IPVS**, estável desde a 1.11, de 2018. Usa o LVS do kernel, com tabelas hash e os algoritmos do IPVS. Foi deprecado na 1.35. Segundo a [documentação](https://kubernetes.io/docs/reference/networking/virtual-ips/) e a [proposta de remoção](https://github.com/kubernetes/enhancements/blob/master/keps/sig-network/5495-deprecate-ipvs-mode-in-kube-proxy/README.md), na 1.40 ele fica desligado por padrão (o kube-proxy se recusa a subir em modo ipvs sem o feature gate `KubeProxyIPVS`) e o código sai de vez na 1.43. O [anúncio de novembro de 2026](https://kubernetes.io/blog/2026/11/16/ipvs-removal/) explica por quê: a API do IPVS casa mal com a semântica de Service, o modo nunca teve todas as funcionalidades, ainda dependia de iptables para parte do trabalho, e os algoritmos do IPVS, que contam conexões localmente, não fazem sentido quando cada nó decide sozinho sobre o mesmo conjunto de pods. É o mesmo problema de [informação parcial](#p2c), em escala de cluster.
- **nftables**, estável desde a 1.33, de 2025. O Service vira uma entrada num mapa, e o sorteio do pod é um `numgen random mod N`. Desde a 1.36 ele é uma linha só, que já faz a tradução para o pod sorteado; antes, cada pod tinha uma cadeia própria. O custo de achar o Service não depende de quantos Services existem, e as atualizações são incrementais.

Há alternativas que substituem o kube-proxy inteiro. O [Cilium](https://docs.cilium.io/en/stable/network/kubernetes/kubeproxy-free/) implementa Services com eBPF. Para tráfego que nasce dentro do cluster, escolhe o pod já no momento do `connect()`, dentro do próprio socket, antes de existir pacote. Para tráfego que vem de fora, decide por pacote, no tc ou no XDP, e é aí que entram o Maglev e o DSR. Fora da nuvem, o MetalLB e o kube-vip fazem o papel do balanceador do tipo `LoadBalancer`, anunciando IPs por ARP ou BGP.

Dois campos do Service mexem diretamente no balanceamento. O `externalTrafficPolicy: Local` só usa pods do nó que recebeu o tráfego, o que preserva o IP de origem e evita um salto extra, ao custo de desbalancear se os pods estiverem mal distribuídos entre os nós. O `trafficDistribution`, estável desde a 1.33, com os valores `PreferSameZone` e `PreferSameNode` estáveis desde a 1.35, prefere pods mais próximos, o que reduz latência e custo de tráfego entre zonas.

## Ingress e Gateway API {#gateway-api}

O Service resolve L4. Para HTTP de fora do cluster, o Kubernetes criou o Ingress: um objeto que descreve hosts, caminhos e certificados, e que um controlador transforma em configuração de proxy. O Ingress chegou à versão estável na 1.19, de agosto de 2020, e logo mostrou os limites. A especificação cobria pouco: host, caminho e TLS. Tudo o mais (reescrita, timeouts, divisão de tráfego, autenticação) virou anotação específica de cada controlador, e um Ingress escrito para um controlador não funcionava em outro.

O controlador mais usado era o ingress-nginx, mantido pela comunidade do Kubernetes. Segundo uma declaração dos comitês do Kubernetes de janeiro de 2026, cerca de metade dos ambientes cloud native dependiam dele, e, segundo o anúncio da aposentadoria, havia anos ele era mantido por uma ou duas pessoas no tempo livre. Em março de 2025, a Wiz divulgou um conjunto de vulnerabilidades que batizou de [IngressNightmare](https://www.wiz.io/blog/ingress-nginx-kubernetes-vulnerabilities), a mais grave com nota 9,8 (CVE-2025-1974): qualquer pod com acesso à rede do cluster podia injetar configuração no nginx pelo webhook de admissão do controlador e executar código com as permissões dele. Em novembro de 2025, o projeto [anunciou a aposentadoria](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/). As últimas versões saíram em março de 2026, e o repositório está arquivado. O NGINX Ingress Controller da F5, que é outro projeto com nome parecido, continua ativo.

A API Ingress em si não vai ser removida, mas está congelada. O caminho recomendado é a Gateway API.

{{< svg src="gateway.svg" caption="Os recursos da Gateway API e quem cuida de cada um." >}}

A [Gateway API](https://gateway-api.sigs.k8s.io/) chegou à versão 1.0 em outubro de 2023. A diferença principal em relação ao Ingress é a divisão de responsabilidades. O projeto descreve três papéis: quem fornece a infraestrutura define uma `GatewayClass` (qual implementação, com quais parâmetros); quem opera o cluster cria um `Gateway` (quais portas, quais certificados, quais namespaces podem se anexar); e quem desenvolve a aplicação escreve rotas, como `HTTPRoute` e `GRPCRoute`, que se anexam ao Gateway. Cada papel mexe no seu recurso, e as permissões do Kubernetes conseguem expressar isso.

A outra diferença é que o que antes era anotação virou especificação: casamento por cabeçalho, método e parâmetro de busca, divisão de tráfego por peso, espelhamento, redirecionamento, reescrita, retries (no canal padrão desde a v1.7, de outubro de 2026), TLS para os backends, rotas TCP, UDP e TLS. E as regras de precedência entre rotas são definidas. Nem todo recurso é obrigatório: casamento por método, espelhamento, reescrita e retries são "Extended", e cada implementação declara quais suporta. Mas o que ela suporta se comporta igual em qualquer implementação conforme.

{{< lb lab="gateway" titulo="Para onde vai esta requisição" >}}

No cenário de precedência, peça `/api/v2/health` e depois `/api/v2/pedidos`: o caminho exato ganha de qualquer prefixo, e entre prefixos ganha o mais longo. Troque o método para `POST` em `/api/qualquer-coisa` e veja a regra com método passar na frente de uma regra de mesmo prefixo sem método. No canary, a divisão é por peso, requisição a requisição, sem afinidade, que é o que se quer para medir uma versão nova com uma fração do tráfego.

A lista de implementações conformes em novembro de 2026 inclui Envoy Gateway, Istio, Cilium, NGINX Gateway Fabric, Traefik, Kong, kgateway e o GKE, entre outras. A mesma API também serve para service mesh, numa iniciativa chamada GAMMA, em que as rotas se anexam a um Service em vez de a um Gateway. Para migrar, o projeto mantém o [ingress2gateway](https://kubernetes.io/blog/2026/03/20/ingress2gateway-1-0-release/), que traduz Ingress e as anotações mais comuns e avisa o que não conseguiu traduzir.

A extensão mais recente é para modelos de linguagem. A [Gateway API Inference Extension](https://gateway-api-inference-extension.sigs.k8s.io/), de 2025, acrescenta um recurso `InferencePool` e um componente que escolhe a réplica do servidor de modelo olhando o que importa para inferência: o que cada réplica já tem no cache de prefixos, qual adaptador LoRA ela já carregou e as métricas de fila e memória do servidor de modelo. É o balanceamento por carga real voltando ao centro, porque, para LLM, o custo de uma requisição varia em ordens de grandeza e o round robin funciona mal.

## API gateway {#api-gateway}

{{< ilustra src="checkpoint.webp" alt="Um posto de controle com quatro guichês: um carimba cartões, outro tem uma catraca, outro dobra e remodela os cartões e o último os desvia para tubos diferentes" >}}

Um API gateway fica no mesmo lugar que um proxy reverso L7 e usa o mesmo mecanismo, mas responde a outras perguntas. O balanceador pergunta para qual servidor a requisição vai. O gateway pergunta, antes disso, se ela pode passar: quem é o cliente, se a chave ou o token são válidos, se ele está dentro da cota, se a versão da API que ele pede ainda existe, e em que formato a resposta deve sair. Depois vêm as métricas por cliente e, nos produtos comerciais, o portal onde desenvolvedores de fora pedem acesso.

A categoria cresceu junto com as APIs públicas e os microsserviços. A Netflix abriu o Zuul em 2013, como a porta de entrada de uma API que recebia mais de 50 mil requisições por segundo de mais de mil tipos de dispositivo. A Mashape abriu o Kong em abril de 2015, construído sobre nginx e Lua. A AWS lançou o API Gateway em julho de 2015, e o Google comprou a Apigee em 2016 por cerca de US$ 625 milhões. Hoje a lista inclui Tyk e KrakenD, em Go, o Apache APISIX, também sobre nginx, e os gateways construídos sobre Envoy. O Kong mudou de modelo: a última versão de código aberto com funcionalidades novas foi a 3.9, de dezembro de 2024, que continua recebendo correções, e até novembro de 2026 as versões seguintes só tinham saído na edição comercial.

A peça mais característica do gateway é o limite de taxa. Os algoritmos clássicos são poucos:

- **Token bucket.** Um balde de fichas que enche a uma taxa fixa até um limite. Cada requisição gasta uma ficha, e sem ficha a resposta é 429. O tamanho do balde define a rajada permitida, e a taxa de reposição define a média. É o que o Envoy usa no limite local.
- **Leaky bucket.** As requisições entram numa fila que esvazia a uma taxa fixa. Suaviza a saída em vez de permitir rajadas. É o método do `limit_req` do nginx.
- **Janela deslizante.** Conta requisições na janela atual e numa fração da anterior. A Cloudflare descreveu em 2017 a aproximação que usa: em 400 milhões de requisições, a decisão errada aconteceu em 0,003% dos casos.

{{< lb lab="tokenbucket" titulo="Token bucket com rajada" >}}

Mande uma rajada com o balde cheio e todas passam. Mande outra logo em seguida e a maior parte leva 429. Depois deixe o tráfego normal acima da taxa de reposição e veja o balde esvaziar e ficar vazio: a média que passa é a taxa de reposição, independentemente do tamanho do balde.

### AI gateways {#ai-gateway}

O nome mais recente da categoria é "AI gateway": um proxy L7 que fica na frente de vários provedores de modelos de linguagem, expõe uma API única (quase sempre compatível com a da OpenAI) e cuida de credenciais, troca de modelo quando um provedor falha, cotas e limites contados em tokens em vez de requisições, e métricas de custo. O Kong lançou a versão dele em fevereiro de 2024, como plugins. O Envoy AI Gateway, de 2025, foi rebatizado de Agent Router em setembro de 2026. O agentgateway, em Rust, é conforme com a Gateway API. É útil não confundir com a Inference Extension: o AI gateway escolhe entre provedores, e a Inference Extension escolhe entre réplicas do seu próprio servidor de modelo.

## Quando o balanceador cai {#quando-cai}

O balanceador está no caminho de tudo, então quando ele falha, falha tudo atrás dele. Os incidentes grandes que se tornaram públicos têm um padrão claro, e não é falta de capacidade.

- **24 de dezembro de 2012, AWS.** Um processo de manutenção foi executado por engano contra os dados de estado dos ELBs em produção, por um desenvolvedor com acesso permanente em vez de aprovado a cada uso. No pior momento, 6,8% dos ELBs da região US-East foram afetados, e a recuperação completa levou quase 24 horas. A Netflix ficou parcialmente fora na véspera de Natal, principalmente nos aparelhos de TV. O [relatório da AWS](https://aws.amazon.com/message/680587/) é uma boa leitura sobre o que significa o estado do balanceador ser um dado crítico.
- **2 de julho de 2019, Cloudflare.** Uma regra nova do WAF tinha uma expressão regular com backtracking catastrófico. Publicada para a rede inteira de uma vez, levou a CPU dos proxies a quase 100% e derrubou o serviço por 27 minutos. O [post-mortem](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/), de John Graham-Cumming, mostra a expressão.
- **8 de junho de 2021, Fastly.** Uma mudança de configuração perfeitamente válida, feita por um cliente, disparou um bug que estava em produção desde maio. 85% da rede passou a responder com erro; em 49 minutos, 95% estava normal.
- **22 de julho de 2021, Akamai.** Uma diretiva de configuração malformada, enviada a um componente de balanceamento do sistema de mapeamento como preparação para um produto novo, fez o componente cair para uma configuração mínima, e o DNS autoritativo da zona `akamaiedge.net`, usada pela borda da Akamai, passou a responder SERVFAIL para parte dos nomes. Durou até uma hora.
- **4 de outubro de 2021, Facebook.** Um comando de manutenção desconectou o backbone inteiro. Os servidores de DNS da empresa, que retiram seus anúncios BGP quando deixam de alcançar os data centers, fizeram exatamente isso. Era o health check funcionando como previsto, num anycast em que todos os pontos concluíram ao mesmo tempo que estavam doentes. Ficou fora por quase seis horas.
- **16 de novembro de 2021, Google Cloud.** Uma condição de corrida no pipeline que propaga a configuração dos clientes para o balanceador global causou quase duas horas de erros.
- **18 de novembro de 2025, Cloudflare.** Uma mudança de permissões num banco de dados fez a consulta que gera um arquivo de configuração do sistema de detecção de bots devolver linhas duplicadas. O arquivo dobrou de tamanho e passou do limite de 200 itens que o proxy novo da empresa aceitava, e ele entrou em pânico; o proxy antigo não caiu, mas passou a dar nota zero de bot para todo o tráfego. O tráfego principal voltou ao normal em pouco mais de três horas, e o último sistema só se recuperou [quase seis horas depois do início](https://blog.cloudflare.com/18-november-2025-outage/).

Em quase todos, a causa é configuração propagada rápido demais para lugares demais. O balanceador é o componente com maior alcance de toda a arquitetura, e a mesma qualidade que o torna útil, aplicar uma decisão a todo o tráfego, faz de cada mudança nele uma mudança em tudo. As defesas que aparecem nos post-mortems se repetem: implantar configuração em etapas, como se implanta código; validar o tamanho e o formato do que se propaga; e ter um jeito de voltar atrás que não dependa do sistema que quebrou.

## Curiosidades {#curiosidades}

### O servidor web que morou no kernel {#khttpd}

A página do C10K listava, em 1999, uma saída mais radical que o epoll: tirar o servidor web do espaço de usuário e colocá-lo dentro do kernel. O Linux chegou a fazer isso.

O khttpd, de Arjan van de Ven, entrou no Linux 2.3.14, em agosto de 1999. Ele atendia só páginas estáticas, direto do kernel, e repassava todo o resto para um servidor comum em espaço de usuário, como o Apache ou o Zeus, que nem precisava saber que o khttpd existia. O README que acompanhava o código comparava a ideia com o nfsd, que também roda no kernel e também faz basicamente "copiar arquivo para a rede". As regras eram conservadoras: o arquivo tinha de existir, ser legível por todo mundo, não ser executável nem diretório, e a URL não podia ter `?`, `..` ou `cgi-bin`. Qualquer outra coisa ia para o servidor de verdade.

A configuração era toda pelo `/proc`, no estilo da época. O exemplo do próprio README era mais ou menos assim:

```sh
modprobe khttpd
echo 80 > /proc/sys/net/khttpd/clientport
echo 8080 > /proc/sys/net/khttpd/serverport
echo /var/www > /proc/sys/net/khttpd/documentroot
echo php3 > /proc/sys/net/khttpd/dynamic
echo 1 > /proc/sys/net/khttpd/start
```

O khttpd escutava a porta 80, servia o que podia, e mandava para o Apache na 8080 tudo que terminasse em `php3` ou não passasse nas regras.

Em 2000, Ingo Molnar, da Red Hat, levou a ideia mais longe com o TUX, um servidor HTTP no kernel muito mais completo, que a Red Hat distribuiu com o nome de Red Hat Content Accelerator. Os números chamaram atenção. No SPECweb99, o benchmark de servidores web da época, uma Dell PowerEdge 6400 de quatro processadores fez [4.200 com o TUX](https://www.spec.org/web99/results/res2000q2/web99-20000626-00054.html) em junho de 2000, contra 1.598 com o IIS 5.0 na mesma máquina um mês antes. Em julho, uma PowerEdge 8450 de oito processadores chegou a [6.387](https://www.spec.org/web99/results/res2000q3/web99-20000710-00057.html), o maior resultado publicado até então. Num teste comparativo que o [LWN registrou em 2001](https://lwn.net/2001/0118/kernel.php3), o próprio khttpd, sem conexões persistentes, perdia para um servidor pequeno em espaço de usuário, o boa: 197 contra 591 requisições por segundo. Com um patch de keep-alive, o khttpd ia a 1.144.

O TUX nunca entrou no kernel oficial. Mexia em estruturas internas demais para o gosto dos mantenedores, e ficou como patch da Red Hat até o RHEL 5. O khttpd, que tinha entrado, foi apodrecendo. Em maio de 2002, [Dan Kegel relatou na lista do kernel](https://lkml.iu.edu/hypermail/linux/kernel/0205.0/0946.html) que ele consumia CPU à toa, falhava de jeitos misteriosos e derrubava o kernel com facilidade, e pediu que alguém o consertasse ou o tirasse. Era o mesmo Dan Kegel da página do C10K. David Miller [respondeu](https://lkml.iu.edu/hypermail/linux/kernel/0205.0/0967.html) que ele ia sair, e que havia evidência de que dava para chegar perto daquele desempenho em espaço de usuário. Christoph Hellwig o removeu no Linux 2.5.30, de agosto de 2002, apontando também que o khttpd lia arquivos por um atalho que pulava camadas do sistema de arquivos. Na série 2.4 ele ficou até a última versão, de 2010, sem ninguém cuidar.

A própria página de Kegel já registrava o consenso que acabou prevalecendo: em vez de pôr o servidor web no kernel, o kernel deveria ganhar os menores ganchos possíveis para que servidores em espaço de usuário fossem rápidos. Foi o que aconteceu. Os ganchos são os que aparecem ao longo deste texto: `sendfile`, epoll, `SO_REUSEPORT`, `EPOLLEXCLUSIVE`, io_uring.

### O que sobrou da ideia {#http-no-kernel}

Ela não morreu em todo lugar. No Windows, o IIS e outros servidores HTTP do sistema passam por um driver em modo kernel, o [http.sys](https://learn.microsoft.com/en-us/iis/get-started/introduction-to-iis/introduction-to-iis-architecture), desde o IIS 6.0, do Windows Server 2003. Ele recebe as conexões, mantém filas de requisição e um cache de respostas que atende sem nem passar para o espaço de usuário. Em 2026 ele continua sendo a base do IIS e de um dos servidores do ASP.NET Core, já com HTTP/2 e HTTP/3. O custo de interpretar HTTP dentro do kernel também apareceu: em abril de 2015, o boletim [MS15-034](https://learn.microsoft.com/en-us/security-updates/securitybulletins/2015/ms15-034) corrigiu uma falha em que uma requisição HTTP preparada podia executar código remotamente no http.sys.

No Linux, a ideia voltou pela parte que fazia sentido. Em 2015 Dave Watson, do Facebook, propôs pôr no kernel só a criptografia simétrica do TLS: o handshake continua no programa, que depois entrega as chaves ao kernel com um `setsockopt`. O [kTLS](https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=3c4d7559159bfe1e3b94df3a657b2cda3a34e218) entrou no Linux 4.13, em 2017, e o ponto principal era que o `sendfile` voltasse a funcionar com HTTPS, mandando o arquivo do page cache para a rede já cifrado, sem passar pela memória do programa.

A Netflix levou isso ao extremo no FreeBSD, onde o kTLS também existe. Drew Gallatin mostrou na EuroBSDCon de 2021 como um único servidor de CDN, com nginx, `sendfile` e TLS feito pela própria placa de rede, chegava a cerca de 380 Gbit/s de vídeo cifrado. Em 2022 o protótipo seguinte [passou de 700 Gbit/s](https://people.freebsd.org/~gallatin/talks/euro2022.pdf), perto dos 800 da meta. O nome de Gallatin aparece também na página do C10K, creditado por recursos de zero-copy no FreeBSD, anos antes.

### De onde vêm alguns nomes {#nomes}

- **F5.** O nome vem da [categoria mais alta da escala Fujita](https://community.f5.com/kb/technicalarticles/where-the-heck-does-the-name-f5-come-from/276771) de tornados, segundo um texto publicado pela própria empresa. Não tem relação com a tecla de recarregar a página, apesar da piada óbvia.
- **HAProxy.** O cabeçalho do código-fonte da série 1.1 explica: um proxy HTTP/TCP com alta disponibilidade, *High Availability*.
- **nginx.** Pronuncia-se "engine x", como diz a [página do projeto](https://nginx.org/en/).
- **Envoy.** Segundo o relato de uma palestra de Matt Klein em 2018, o projeto ia se chamar Lyft Proxy, e o nome saiu de um dicionário de sinônimos, procurando por "proxy".
- **Seesaw.** O Google também abriu, em 2016, um balanceador baseado em LVS e escrito em Go, o [Seesaw](https://github.com/google/seesaw), que substituiu duas plataformas internas anteriores.
- **418 I'm a teapot.** Um código de status HTTP que nasceu como piada de 1º de abril, na [RFC 2324](https://www.rfc-editor.org/rfc/rfc2324), de 1998, para cafeteiras controladas pela rede. Ele foi usado de brincadeira tantas vezes que a [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110#name-418-unused), de 2022, reservou o número para que ninguém o reaproveite.

## Juntando tudo {#juntando}

Este é o simulador com todos os controles que apareceram ao longo do texto.

{{< lb lab="simulador" nivel="final" titulo="O simulador completo" >}}

Alguns experimentos que reproduzem as seções anteriores:

- **Servidor lento.** Marque um servidor como lento na lista abaixo do simulador e compare round robin, least connections, power of two choices e peak EWMA. O EWMA reage mais rápido quando o servidor fica lento de repente.
- **Falha sem e com proteção.** Desligue o health check e desligue um servidor: erros. Ligue o retry: os erros viram latência. Ligue a ejeção passiva: o servidor sai em segundos, sem checagem ativa nenhuma.
- **Informação velha.** Ponha o intervalo dos relatórios de carga em 1,5 segundo e compare least connections com power of two choices.
- **Cache.** Ligue o cache local e compare round robin com hash consistente. Depois mude o número de servidores com cada algoritmo de hash.
- **Saturação.** Suba as requisições até o aviso ficar vermelho e veja a diferença entre o p50 e o p99 crescer muito antes de os erros aparecerem.

O que o simulador não mostra é o que fica fora do modelo: rede, TLS, conexões novas, deploys, configuração errada. Ele mostra a parte que se pode raciocinar com papel e caneta, que é por onde todo dimensionamento deveria começar.

## A história inteira numa lista {#linha-do-tempo}

{{< lb lab="linha" titulo="Linha do tempo, de 1993 a 2026" >}}

Olhando a lista inteira, as ideias voltam em ciclos. O balanceamento começou no DNS, foi para uma caixa no ponto de entrada, virou software no Linux, se espalhou por várias instâncias iguais com hash consistente e chegou a um proxy ao lado de cada serviço, programado por uma API. O que mudou a cada etapa foi onde a decisão é tomada e quanta informação ela tem: o DNS decidia uma vez por TTL sem saber nada, a caixa decidia por conexão sabendo quem estava vivo, o proxy L7 decide por requisição sabendo o que ela pede, e o mesh decide no cliente sabendo a latência de cada réplica. Os problemas de 1994, carga torta, servidor morto recebendo tráfego e cache frio depois de uma mudança, continuam sendo os que aparecem num cluster de Kubernetes. Só ficaram mais rápidos.

## Referências {#referencias}

Os fatos, números e datas deste texto saíram das fontes abaixo. Quando uma página original saiu do ar, o link aponta para a cópia do Internet Archive.

### Curiosidades

- [O patch do Linux 2.3.14](https://cdn.kernel.org/pub/linux/kernel/v2.3/patch-2.3.14.gz), que trouxe o khttpd com o README de Arjan van de Ven, e o [commit que o removeu](https://git.kernel.org/pub/scm/linux/kernel/git/tglx/history.git/commit/?id=ba04edba7c78a6f4e097b44ac855bfc7587d2277) no 2.5.30
- A discussão de 2002 na LKML, a partir da [mensagem de Dan Kegel](https://lkml.iu.edu/hypermail/linux/kernel/0205.0/0946.html), e a [nota do LWN de 2001](https://lwn.net/2001/0118/kernel.php3) com o comparativo entre khttpd, boa e TUX
- Os resultados do TUX no SPECweb99, na [lista oficial da SPEC](https://www.spec.org/web99/results/web99.html)
- Microsoft, [arquitetura do IIS e o http.sys](https://learn.microsoft.com/en-us/iis/get-started/introduction-to-iis/introduction-to-iis-architecture), e o boletim [MS15-034](https://learn.microsoft.com/en-us/security-updates/securitybulletins/2015/ms15-034)
- Jake Edge, [TLS in the kernel](https://lwn.net/Articles/666509/) (LWN, 2015), e o [commit do kTLS](https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=3c4d7559159bfe1e3b94df3a657b2cda3a34e218) no Linux 4.13
- Drew Gallatin, [Serving Netflix Video at 400Gb/s on FreeBSD](https://people.freebsd.org/~gallatin/talks/euro2021.pdf) (EuroBSDCon 2021) e [a continuação de 2022](https://people.freebsd.org/~gallatin/talks/euro2022.pdf)

### Livros

- Tony Bourke, *Server Load Balancing* (O'Reilly, 2001). O retrato da era das caixas, com capítulos sobre NAT, DSR e os produtos da Alteon, Cisco, F5 e Foundry
- Chandra Kopparapu, *Load Balancing Servers, Firewalls, and Caches* (Wiley, 2002). Inclui balanceamento global, de firewalls e de caches
- W. Richard Stevens, Bill Fenner e Andrew M. Rudoff, *UNIX Network Programming, Vol. 1: The Sockets Networking API* (3ª ed., Addison-Wesley, 2003). Capítulo 6, sobre `select` e `poll`, e capítulo 30, sobre os modelos de servidor com pre-fork e pre-thread. Kegel manda ler primeiro a edição anterior, de Stevens sozinho (*Networking APIs: Sockets and XTI*, 2ª ed., Prentice Hall, 1998)
- Kevin R. Fall e W. Richard Stevens, *TCP/IP Illustrated, Vol. 1* (2ª ed., Addison-Wesley, 2011). Round robin no DNS (11.6), TIME_WAIT (13.5.2) e a fila de conexões (13.7.4)
- Ilya Grigorik, *High Performance Browser Networking* (O'Reilly, 2013), [aberto online](https://hpbn.co/). Os capítulos de [TLS](https://hpbn.co/transport-layer-security-tls/) e de [HTTP/2](https://hpbn.co/http2/), sobre retomada de sessão e conexão única por origem
- Betsy Beyer, Chris Jones, Jennifer Petoff e Niall Richard Murphy (orgs.), *Site Reliability Engineering* (O'Reilly, 2016), [aberto online](https://sre.google/sre-book/table-of-contents/). Capítulos [19](https://sre.google/sre-book/load-balancing-frontend/) e [20](https://sre.google/sre-book/load-balancing-datacenter/), sobre balanceamento na borda e no data center, e [21](https://sre.google/sre-book/handling-overload/) e [22](https://sre.google/sre-book/addressing-cascading-failures/), sobre sobrecarga e falhas em cascata
- Betsy Beyer e outros (orgs.), *The Site Reliability Workbook* (O'Reilly, 2018). O capítulo 11, [Managing Load](https://sre.google/workbook/managing-load/), explica por que o balanceador global do Google usa anycast estabilizado pelo Maglev, e não DNS
- Michael T. Nygard, *Release It!* (2ª ed., Pragmatic Bookshelf, 2018). Circuit breaker, bulkheads, load shedding e o capítulo de interconexão, com DNS e balanceamento
- Martin Kleppmann, *Designing Data-Intensive Applications* (O'Reilly, 2017; 2ª ed. com Chris Riccomini, 2026). O roteamento de requisições em sistemas particionados
- Brendan Burns, *Designing Distributed Systems* (O'Reilly, 2018; 2ª ed., 2024). Serviços replicados atrás de balanceador e a diferença entre estar vivo e estar pronto
- Brendan Gregg, *Systems Performance* (2ª ed., Addison-Wesley, 2020) e *BPF Performance Tools* (Addison-Wesley, 2019). Os capítulos de rede, para medir o que o balanceador e o kernel estão fazendo
- Liz Rice, *Learning eBPF* (O'Reilly, 2023). Capítulo 8, sobre eBPF em rede
- James Strong e Vallery Lancey, *Networking and Kubernetes* (O'Reilly, 2021). Netfilter, conntrack, iptables e IPVS no capítulo 2, e as abstrações de rede do Kubernetes no capítulo 5
- Brendan Burns, Joe Beda, Kelsey Hightower e Lachlan Evenson, *Kubernetes: Up and Running* (3ª ed., O'Reilly, 2022). Capítulos 7, sobre Service, e 8, sobre Ingress
- Theo Schlossnagle, *Scalable Internet Architectures* (Sams, 2006). Capítulo 5, sobre a confusão em torno de balanceamento
- John Allspaw, *The Art of Capacity Planning: Scaling Web Resources* (O'Reilly, 2008); 2ª ed. de Arun Kejariwal e John Allspaw, *Scaling Web Resources in the Cloud* (O'Reilly, 2017)
- Cal Henderson, *Building Scalable Web Sites* (O'Reilly, 2006). A experiência do Flickr
- Larry L. Peterson e Bruce S. Davie, *Computer Networks: A Systems Approach* (6ª ed., Morgan Kaufmann, 2021), [aberto online](https://book.systemsapproach.org/applications/overlays.html). A seção sobre CDNs usa hash consistente para escolher o servidor
- Sam Newman, *Building Microservices* (2ª ed., O'Reilly, 2021), e Chris Richardson, *Microservices Patterns* (Manning, 2018), sobre API gateways
- James Gough, Daniel Bryant e Matthew Auburn, *Mastering API Architecture* (O'Reilly, 2022). Capítulos 3, sobre API gateways, e 4, sobre service mesh

### Textos curtos que valem a leitura

- Willy Tarreau, [Making applications scalable with Load Balancing](http://wtarreau.blogspot.com/2006/11/making-applications-scalable-with-load.html) (2006)
- Marc Brooker, [The power of two random choices](https://brooker.co.za/blog/2012/01/17/two-random.html) (2012) e [Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) (2019)
- David Yanacek, [Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/) (2019)
- Tyler McMullen, [Load Balancing is Impossible](https://www.infoq.com/presentations/load-balancing/) (QCon SF 2016)
- Envoy, [Life of a Request](https://www.envoyproxy.io/docs/envoy/latest/intro/life_of_a_request)
- Marek Majkowski, [Why does one NGINX worker take all the load?](https://blog.cloudflare.com/the-sad-state-of-linux-socket-balancing/) (2017)

### Artigos e textos fundamentais

- Katz, Butler e McGrath, [A Scalable HTTP Server: The NCSA Prototype](https://web.archive.org/web/19961227000628/http://www.ncsa.uiuc.edu:80/InformationServers/Conferences/CERNwww94/www94.ncsa.html) (1994). O relato do primeiro cluster web, com os números de crescimento e a `www2` sobrecarregada
- Dan Kegel, [The C10K problem](http://www.kegel.com/c10k.html) (1999, atualizado até 2014), e a [versão de 1999](http://web.archive.org/web/19990508164301/http://www.kegel.com:80/c10k.html)
- Jonathan Lemon, [Kqueue: A generic and scalable event notification facility](https://people.freebsd.org/~jlemon/papers/kqueue.pdf) (USENIX 2001)
- Molloy e Lever, [Accept() Scalability on Linux](https://www.usenix.org/legacy/event/usenix2000/freenix/full_papers/molloy/molloy_html/index.html) (USENIX 2000)
- Wensong Zhang, [Linux Virtual Server for Scalable Network Services](https://www.linuxvirtualserver.org/ols/lvs.pdf) (Ottawa Linux Symposium, 2000)
- Robert Graham, [The C10M problem](http://c10m.robertgraham.com/p/manifesto.html) (2013)
- Luigi Rizzo, [netmap: a novel framework for fast packet I/O](https://www.usenix.org/conference/atc12/technical-sessions/presentation/rizzo) (USENIX ATC 2012)
- Jens Axboe, [Efficient IO with io_uring](https://kernel.dk/io_uring.pdf) (2019)
- Barroso, Dean e Hölzle, [Web Search for a Planet: The Google Cluster Architecture](https://static.googleusercontent.com/media/research.google.com/en//archive/googlecluster-ieee.pdf) (IEEE Micro, 2003)
- Dean e Barroso, [The Tail at Scale](https://www.barroso.org/publications/TheTailAtScale.pdf) (Communications of the ACM, 2013)
- Hunt, Goldszmidt, King e Mukherjee, [Network Dispatcher: a connection router for scalable Internet services](http://web.archive.org/web/2000/http://www7.scu.edu.au/programme/fullpapers/1899/com1899.htm) (WWW7, 1998). O balanceador da IBM das Olimpíadas de 1996 e 1998
- Fox, Gribble, Chawathe, Brewer e Gauthier, [Cluster-Based Scalable Network Services](https://doi.org/10.1145/268998.266662) (SOSP 1997)
- Pai e outros, [Locality-Aware Request Distribution in Cluster-based Network Servers](https://doi.org/10.1145/291069.291048) (ASPLOS 1998). O LARD, que distribui pelo conteúdo pensando no cache
- Cardellini, Casalicchio, Colajanni e Yu, [The State of the Art in Locally Distributed Web-Server Systems](https://doi.org/10.1145/508352.508355) (ACM Computing Surveys, 2002). O panorama acadêmico da era das caixas
- Welsh, Culler e Brewer, [SEDA: An Architecture for Well-Conditioned, Scalable Internet Services](https://doi.org/10.1145/502034.502057) (SOSP 2001)
- Matt Klein, [Introduction to modern network load balancing and proxying](http://web.archive.org/web/20180116071553/https://blog.envoyproxy.io/introduction-to-modern-network-load-balancing-and-proxying-a57f6ff80236) (2017)

### Algoritmos

- Azar, Broder, Karlin e Upfal, [Balanced allocations](https://dl.acm.org/doi/10.1145/195058.195412) (STOC 1994)
- Michael Mitzenmacher, [The Power of Two Choices in Randomized Load Balancing](https://www.eecs.harvard.edu/~michaelm/postscripts/mythesis.pdf) (tese, 1996), a [versão em revista](https://www.eecs.harvard.edu/~michaelm/postscripts/tpds2001.pdf) (IEEE TPDS, 2001), e [How useful is old information?](https://doi.org/10.1109/71.824633) (IEEE TPDS, 2000)
- Karger e outros, [Consistent hashing and random trees](https://dl.acm.org/doi/10.1145/258533.258660) (STOC 1997)
- Thaler e Ravishankar, [Using name-based mappings to increase hit rates](https://www.cs.ucr.edu/~ravi/Papers/Jrnl/HRW98.pdf) (IEEE/ACM ToN, 1998). O rendezvous hashing
- Lamping e Veach, [A Fast, Minimal Memory, Consistent Hash Algorithm](https://arxiv.org/abs/1406.2294) (2014). O jump hash
- Mirrokni, Thorup e Zadimoghaddam, [Consistent Hashing with Bounded Loads](https://arxiv.org/abs/1608.01350) (arXiv 2016; SODA 2018), e o [post do Google Research](https://research.google/blog/consistent-hashing-with-bounded-loads/) sobre o uso no Vimeo
- [O commit do smooth weighted round robin no nginx](https://github.com/nginx/nginx/commit/52327e0627f49dbda1e8db695e63a4b0af4448b1) (2012)
- Lu e outros, [Join-Idle-Queue: A novel load balancing algorithm for dynamically scalable web services](https://doi.org/10.1016/j.peva.2011.07.015) (Performance Evaluation, 2011)
- Vulimiri e outros, [Low Latency via Redundancy](https://doi.org/10.1145/2535372.2535392) (CoNEXT 2013)
- Steve Jenson, [Beyond Round Robin: Load Balancing for Latency](https://linkerd.io/2016/03/16/beyond-round-robin-load-balancing-for-latency/) (Linkerd, 2016)

### Hyperscalers

- Eisenbud e outros, [Maglev: A Fast and Reliable Software Network Load Balancer](https://www.usenix.org/system/files/conference/nsdi16/nsdi16-paper-eisenbud.pdf) (NSDI 2016)
- Patel e outros, [Ananta: Cloud Scale Load Balancing](https://conferences.sigcomm.org/sigcomm/2013/papers/sigcomm/p207.pdf) (SIGCOMM 2013)
- Gandhi e outros, [Duet: Cloud Scale Load Balancing with Hardware and Software](https://www.microsoft.com/en-us/research/publication/duet-cloud-scale-load-balancing-with-hardware-and-software/) (SIGCOMM 2014)
- Miao e outros, [SilkRoad: Making Stateful Layer-4 Load Balancing Fast and Cheap Using Switching ASICs](https://doi.org/10.1145/3098822.3098824) (SIGCOMM 2017)
- Dalton e outros, [Andromeda: Performance, Isolation, and Velocity at Scale in Cloud Network Virtualization](https://www.usenix.org/conference/nsdi18/presentation/dalton) (NSDI 2018)
- Araújo e outros, [Balancing on the Edge: Transport Affinity without Network State](https://www.usenix.org/conference/nsdi18/presentation/araujo) (NSDI 2018), sobre a Fastly
- [Open-sourcing Katran](https://engineering.fb.com/2018/05/22/open-source/open-sourcing-katran-a-scalable-network-load-balancer/) (Facebook, 2018)
- [GLB: GitHub's open source load balancer](https://github.blog/2018-08-08-glb-director-open-source-load-balancer/) (2018)
- David Wragg, [Unimog, Cloudflare's edge load balancer](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/) (2020)
- [How we built Pingora](https://blog.cloudflare.com/how-we-built-pingora-the-proxy-that-connects-cloudflare-to-the-internet/) (Cloudflare, 2022)
- Høiland-Jørgensen e outros, [The eXpress Data Path: Fast Programmable Packet Processing in the Operating System Kernel](https://doi.org/10.1145/3281411.3281443) (CoNEXT 2018)

### História

- [The LocalDirector](https://jma.com/ld.html), o relato de John Mayes sobre a origem do produto
- O registro S-1 de abertura de capital da [F5](https://www.sec.gov/Archives/edgar/data/1048695/0001047469-99-013872.txt) (abril de 1999), e os anúncios da compra da [ArrowPoint](https://newsroom.cisco.com/c/r/newsroom/en/us/a/y2000/m05/cisco-systems-to-acquire-arrowpoint-communications.html) e da [Alteon](https://www.sec.gov/Archives/edgar/data/72911/000090342300000344/0000903423-00-000344-0001.txt) (2000)
- [The History of HAProxy](https://www.haproxy.com/blog/the-history-of-haproxy) e o [CHANGELOG da 1.3](https://www.haproxy.org/download/1.3/src/CHANGELOG), com as datas de 2000 e 2001
- Andrew Alexeev, [nginx](https://aosabook.org/en/v2/nginx.html), em *The Architecture of Open Source Applications*, vol. II (2012)
- Matthew Gray, [Web Growth Summary](http://web.archive.org/web/19990117030254/http://www.mit.edu:80/people/mkgray/net/web-growth-summary.html) (MIT, 1993 a 1997)
- [A pesquisa da Netcraft de setembro de 2014](http://web.archive.org/web/20230203230453/https://news.netcraft.com/archives/2014/09/24/september-2014-web-server-survey.html), com os marcos de 1995 a 2014, e a de [setembro de 2026](https://www.netcraft.com/blog/september-2026-web-server-survey)
- [Cisco Visual Networking Index 2017–2022](http://web.archive.org/web/20190302120807/https://www.cisco.com/c/en/us/solutions/collateral/service-provider/visual-networking-index-vni/white-paper-c11-741490.html), com a tabela de tráfego desde 1992
- Stephen Adler, [The Slashdot Effect](http://web.archive.org/web/19990429011530/http://ssadler.phy.bnl.gov:80/adler/SDE/SlashDotEffect.html) (1999)
- William LeFebvre, [CNN.com: Facing a World Crisis](https://www.usenix.org/conference/lisa-2001/cnncom-facing-world-crisis) (LISA 2001)
- [Bringing Pokémon GO to life on Google Cloud](https://cloud.google.com/blog/products/containers-kubernetes/bringing-pokemon-go-to-life-on-google-cloud) (2016)

### Protocolos

- [RFC 1794](https://www.rfc-editor.org/rfc/rfc1794): balanceamento por DNS (1995)
- [RFC 2991](https://www.rfc-editor.org/rfc/rfc2991) e [RFC 2992](https://www.rfc-editor.org/rfc/rfc2992): ECMP e o problema do rehash (2000)
- [RFC 2003](https://www.rfc-editor.org/rfc/rfc2003) e [RFC 2784](https://www.rfc-editor.org/rfc/rfc2784): IP-in-IP e GRE
- [RFC 4786](https://www.rfc-editor.org/rfc/rfc4786): operação de serviços anycast
- [RFC 9293](https://www.rfc-editor.org/rfc/rfc9293): TCP
- [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239): o cabeçalho `Forwarded`
- [Especificação do PROXY protocol](https://www.haproxy.org/download/3.4/doc/proxy-protocol.txt)
- [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110), [RFC 9112](https://www.rfc-editor.org/rfc/rfc9112) e [RFC 9113](https://www.rfc-editor.org/rfc/rfc9113): semântica HTTP, HTTP/1.1 e HTTP/2
- [RFC 9000](https://www.rfc-editor.org/rfc/rfc9000) e [RFC 9114](https://www.rfc-editor.org/rfc/rfc9114): QUIC e HTTP/3, e o draft [QUIC-LB](https://datatracker.ietf.org/doc/draft-ietf-quic-load-balancers/)
- [RFC 9846](https://www.rfc-editor.org/rfc/rfc9846) (que tornou obsoleta a [RFC 8446](https://www.rfc-editor.org/rfc/rfc8446)), [RFC 6066](https://www.rfc-editor.org/rfc/rfc6066), [RFC 8470](https://www.rfc-editor.org/rfc/rfc8470) e [RFC 9849](https://www.rfc-editor.org/rfc/rfc9849): TLS 1.3, SNI, 425 Too Early e ECH
- [gRPC Load Balancing](https://grpc.io/blog/grpc-load-balancing/) (2017) e [gRPC Load Balancing on Kubernetes without Tears](https://kubernetes.io/blog/2018/11/07/grpc-load-balancing-on-kubernetes-without-tears/) (2018)

### Documentação

- Linux: [ip-sysctl](https://docs.kernel.org/networking/ip-sysctl.html), [nf_conntrack](https://docs.kernel.org/networking/nf_conntrack-sysctl.html), [socket(7)](https://man7.org/linux/man-pages/man7/socket.7.html) e [epoll(7)](https://man7.org/linux/man-pages/man7/epoll.7.html)
- [Configuração do HAProxy 3.4](https://www.haproxy.org/download/3.4/doc/configuration.txt)
- [Módulo upstream do nginx](https://nginx.org/en/docs/http/ngx_http_upstream_module.html) e [CHANGES](https://nginx.org/en/CHANGES)
- Envoy: [algoritmos de balanceamento](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancers), [outlier detection](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier), [circuit breaking](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking) e [xDS](https://www.envoyproxy.io/docs/envoy/latest/api-docs/xds_protocol)
- Kubernetes: [Service](https://kubernetes.io/docs/concepts/services-networking/service/), [Virtual IPs and Service Proxies](https://kubernetes.io/docs/reference/networking/virtual-ips/), [EndpointSlices](https://kubernetes.io/docs/concepts/services-networking/endpoint-slices/), [kube-proxy com nftables](https://kubernetes.io/blog/2025/02/28/nftables-kube-proxy/) e [o anúncio da remoção do backend IPVS](https://kubernetes.io/blog/2026/11/16/ipvs-removal/), deprecado no 1.35
- Ingress: [aposentadoria do ingress-nginx](https://kubernetes.io/blog/2025/11/11/ingress-nginx-retirement/), [a declaração de janeiro de 2026](https://kubernetes.io/blog/2026/01/29/ingress-nginx-statement/) e [IngressNightmare](https://www.wiz.io/blog/ingress-nginx-kubernetes-vulnerabilities)
- [Gateway API](https://gateway-api.sigs.k8s.io/), com [papéis](https://gateway-api.sigs.k8s.io/docs/concepts/roles-and-personas/), [implementações](https://gateway-api.sigs.k8s.io/implementations/) e [Inference Extension](https://gateway-api-inference-extension.sigs.k8s.io/)
- [Cilium sem kube-proxy](https://docs.cilium.io/en/stable/network/kubernetes/kubeproxy-free/) e [Istio ambient](https://istio.io/latest/docs/ambient/overview/)
- [Preços do Elastic Load Balancing](https://aws.amazon.com/elasticloadbalancing/pricing/) e [visão geral do Cloud Load Balancing](https://docs.cloud.google.com/load-balancing/docs/load-balancing-overview)

### Post-mortems

- AWS, [Summary of the December 24, 2012 Amazon ELB Service Event](https://aws.amazon.com/message/680587/)
- Cloudflare, [2 de julho de 2019](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/) e [18 de novembro de 2025](https://blog.cloudflare.com/18-november-2025-outage/)
- Fastly, [Summary of June 8 outage](https://www.fastly.com/blog/summary-of-june-8-outage) (2021)
- Akamai, [resumo da causa raiz de 22 de julho de 2021](https://seclists.org/nanog/2021/Jul/207), reproduzido na lista NANOG
- Facebook, [More details about the October 4 outage](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/) (2021)
- Google Cloud, [incidente do Cloud Load Balancing de 16 de novembro de 2021](https://status.cloud.google.com/incidents/6PM5mNd43NbMqjCZ5REh)
