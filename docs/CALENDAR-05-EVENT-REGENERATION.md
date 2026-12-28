# CALENDAR-05 (#553) — regenerar a playlist a cada evento

Gatilho, não composição: muda **quando** gerar e **qual evento** cobrir. O motor e as regras do destino são os mesmos.

**Estado:** ativo em produção (`ACTIVE`, lido no servidor em 28/12/2026).

## Contrato
- Opt-in por destino em *Composição por evento → Sequência por evento*, com antecedência de 5, 15 ou 30 min. Exige `SEQUENCE_PER_EVENT` e destino automático.
- Interruptor do operador: `CALENDAR_05_EVENT_REGENERATION_MODE=ACTIVE`. Sem ele, a opção fica salva e o horário diário continua. Essa é também a reversão.
- Com tudo ligado, o agendador avalia o calendário a cada 5 min e **não executa** o horário diário daquele destino. `dailyScheduleMinutes` fica salvo e volta a valer ao desligar.
- Um evento por vez, em ordem cronológica. Cada evento vira um `TargetScheduleRun` com chave por impressão digital (destino, evento, início, fim, fuso), que herda dedupe, retentativa e recuperação após reinício.
- Evento remarcado gera nova chave e uma nova geração, exceto quando a última playlist publicada no destino foi feita para esse mesmo evento e só o horário mudou:
  - início e fim mudaram até 15 min; ou
  - o evento já começou e o início mudou até 2 h (trocar a playlist interromperia o uso).
  - A comparação é sempre com o horário publicado (`details.calendarEvent`, com o id do evento só em hash), então mudanças pequenas não se acumulam. Publicações anteriores a essa regra não têm o registro e seguem a regra antiga.
- Evento cancelado some da decisão. A geração revalida o evento ao ler o calendário e, se ele sumiu, não publica nem limpa a playlist, mesmo com "esvaziar playlist".
- Sem evento à frente: nada acontece e a playlist é mantida.
- Evento já publicado segura a playlist até terminar, mesmo que o seguinte entre na antecedência. Assim a troca não acontece durante um evento em uso. Consequência: em eventos colados, o seguinte é gerado depois que o anterior termina.
- Evento encerrado sem publicar (bloqueado, sem alteração ou com as 3 tentativas esgotadas) não segura a playlist: o próximo evento segue a própria antecedência.
- Uma geração agendada por vez em cada destino. Se o evento for remarcado ou o modo mudar durante uma geração, o outro gatilho espera o ciclo seguinte. Execução morta por reinício antes da escrita não segura o destino; as demais liberam após 30 min.
- Limite do Spotify (429): espera de até 60 s é absorvida na mesma geração. Acima disso, a tentativa termina, o evento não é repetido e o bloqueio gravado evita novas chamadas até o prazo do Spotify.
- Ao voltar para o modo horário, se o horário do dia já passou e ainda não rodou, ele roda no próximo ciclo.
- Em destinos KEEP_FILLED, cada evento **substitui** a playlist (caminho de rebuild), porque os itens do evento anterior não valem para o próximo. A geração não reutiliza a evidência de ordem da simulação aprovada, que cobre o dia inteiro.

## Limites
- O evento é conferido no início da geração e de novo como última verificação antes da escrita (`summary.calendarEventPrewrite`). Uma mudança nos instantes entre essa conferência e a escrita ainda pode passar.
  - Evento cancelado, remarcado ou que deixou de atender ao filtro (`BLOCKED_EVENT_CHANGED`): nada é publicado e a playlist fica como estava. O evento remarcado tem chave nova e é reavaliado no próximo tick. Se ele voltar exatamente ao horário original, não é gerado de novo.
  - Calendário indisponível (`BLOCKED_CALENDAR_UNAVAILABLE`): nada é publicado e o agendador tenta de novo, dentro do limite de tentativas.
- Sem debounce próprio: o intervalo de 5 min do agendador faz esse papel.
- **Custo:** cada evento é uma geração completa no Spotify (dezenas de chamadas). Eventos com menos de 10 min são ignorados (`EVENT_REGENERATION_MIN_EVENT_MS`); avalie a cota antes de ligar.

## Consumo do Spotify (dados de 28/10 a 05/11)
Geração normal do Carro: ~30 chamadas. Os picos de 72 a 132 vinham da releitura completa dos catálogos de podcast quando o cache de 24 h vencia (~110 páginas por dia). Agora o catálogo vencido é atualizado pela primeira página (1 chamada por programa), confirmada pelo `total` do Spotify; há leitura completa se o total não bater, se não houver sobreposição e a cada 30 dias.
