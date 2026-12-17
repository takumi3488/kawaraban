// RSS リーダー: 購読・新着取得・既読/未読と、Web とモバイルの同期。
//
// サーバー（Cloudflare Workers + D1）: 購読（ユーザーごと、正規化 URL で一意）・記事・既読レジスタの唯一の正本。
//   取得: Cron Trigger が期限の来たフィードを Queue へ積む。Queue は at-least-once で、同じフィードの
//   メッセージが重複・再配送され得る。consumer は D1 の条件付き UPDATE（now >= nextAt のときだけ
//   nextAt を進める）で取得権を取り、取れなければ何もせず ack する。これで重複配送でも礼儀を守る。
//   取得は購読中のフィードだけを、最小間隔と Retry-After を守って条件付き GET する。
//   200 で新着を足し、304 は何も変えない（304 は ETag/Last-Modified を持つときだけ返り得る）。
//   429 は Retry-After まで待つ。410 は以後取得しない。
// 既読: 端末が「既読にする/未読に戻す」操作（id = (端末, 連番)、時刻 t 付き）を貯めて送る。
//   サーバーは id で重複を捨て、記事ごとに (t, 端末, 連番) が最大の操作を採る（LWW レジスタ）。
//   「すべて既読」は端末が見ている記事だけを対象にする（後から届いた新着は未読のまま）。
// 端末（Web=1・モバイル=2）: サーバーの写しで読み、同期は一覧/フィード画面でだけ行う。
// 画面: List / Article / Feeds だけ。確認ダイアログ（モーダル）の状態は存在しない。
module rssreader {
  pure val FEEDS = 1.to(2)            // 正規化したフィード URL
  pure val IDX = 1.to(2)              // フィードごとの記事番号
  pure val DEVS = Set(1, 2)           // 1 = Web、2 = モバイル
  pure val MIN_GAP = 2                // 同じフィードへの最小取得間隔（時刻単位）
  pure val RETRY = 3                  // 429 の Retry-After
  pure val MAX_NOW = 8                // 有限化のための時刻上限
  pure val MAX_OPS = 5                // 有限化のための端末操作数の上限

  type Entry = (int, int)             // (フィード, 番号)
  type Op = { d: int, n: int, e: Entry, read: bool, t: int }
  type Stamp = { read: bool, t: int, d: int, n: int }
  type Fetch = { validator: bool, nextAt: int, last: int, gone: bool }
  type Dev = {
    feeds: Set[int],                  // 写し: 購読中のフィード
    entries: Set[Entry],              // 写し: 見える記事
    reads: Entry -> bool,             // 写し: 既読か（楽観的に即反映）
    localRev: int,
    pending: List[Op],                // 未送信（送ったが応答を失ったものも残る）
    screen: str,                      // List | Article | Feeds
    current: Entry,                   // Article で開いている記事（他は (0, 0)）
    nextN: int
  }
  type State = {
    subs: int -> bool,                // フィード -> 購読中か（キー = 正規化 URL なので重複しない）
    arrived: Set[Entry],              // 取得済みの記事
    fetch: int -> Fetch,
    queue: Set[int],                  // Queue に残っているメッセージ（フィード）。重複は同じ要素
    reg: Entry -> Stamp,              // 既読レジスタ（無ければ未読）
    rev: int,
    devs: int -> Dev,
    now: int,
    // ゴースト（検査用）
    issued: Set[Op],                  // 端末で作った全操作
    applied: Set[Op],                 // サーバーが受理した操作（LWW で負けたものも含む）
    dropped: Set[Op],                 // 購読解除済みフィードの記事への操作として捨てたもの
    readTargets: Set[Entry],          // read=true の操作の対象になった記事
    politeOk: bool,                   // 最小間隔・Retry-After を一度も破っていない
    skipped: int,                     // 取得権を取れず捨てたメッセージ数
    lastSub: str,                     // created | duplicate
    event: str
  }
  var s: State

  // ---- 補助 ----
  pure def oid(o: Op): (int, int) = (o.d, o.n)
  pure def elems(l: List[Op]): Set[Op] = l.foldl(Set(), (acc, o) => acc.union(Set(o)))
  pure def newer(a: Stamp, b: Stamp): bool =
    a.t > b.t or (a.t == b.t and (a.d > b.d or (a.d == b.d and a.n > b.n)))
  pure def stampOf(o: Op): Stamp = { read: o.read, t: o.t, d: o.d, n: o.n }
  pure def isRead(reg: Entry -> Stamp, e: Entry): bool = reg.keys().contains(e) and reg.get(e).read
  pure def liveFeeds(subs: int -> bool): Set[int] = subs.keys().filter(f => subs.get(f))
  pure def visible(subs: int -> bool, arrived: Set[Entry]): Set[Entry] =
    arrived.filter(e => liveFeeds(subs).contains(e._1))
  pure def max2(a: int, b: int): int = if (a > b) a else b

  pure val noEntry: Entry = (0, 0)
  pure val emptyDev: Dev = {
    feeds: Set(), entries: Set(), reads: Map(), localRev: 0, pending: List(),
    screen: "List", current: noEntry, nextN: 0
  }
  pure val initState: State = {
    subs: Map(), arrived: Set(),
    fetch: FEEDS.mapBy(_ => { validator: false, nextAt: 0, last: -100, gone: false }), queue: Set(),
    reg: Map(), rev: 0, devs: DEVS.mapBy(_ => emptyDev), now: 0,
    issued: Set(), applied: Set(), dropped: Set(), readTargets: Set(),
    politeOk: true, skipped: 0, lastSub: "", event: "init"
  }
  action init = s' = initState

  def dev(d: int): Dev = s.devs.get(d)

  // ---- 時間 ----
  action tick = all { s.now < MAX_NOW, s' = { ...s, now: s.now + 1, event: "tick" } }

  // ---- 購読（オンライン操作。サーバーが即答する） ----

  // 同じ正規化 URL が購読中なら作らず既存を返す
  action subscribeWith(f: int): bool = all {
    FEEDS.contains(f),
    if (liveFeeds(s.subs).contains(f)) s' = { ...s, lastSub: "duplicate", event: "subscribe" }
    else s' = { ...s, subs: s.subs.put(f, true), rev: s.rev + 1, lastSub: "created", event: "subscribe" }
  }
  action subscribe = nondet f = FEEDS.oneOf() subscribeWith(f)

  action unsubscribeWith(f: int): bool = all {
    liveFeeds(s.subs).contains(f),
    s' = { ...s, subs: s.subs.set(f, false), rev: s.rev + 1, event: "unsubscribe" }
  }
  action unsubscribe = nondet f = FEEDS.oneOf() unsubscribeWith(f)

  // ---- 取得器（Cron → Queue → consumer） ----

  // Cron: 期限の来た購読中フィードを積む。前回のメッセージが残っていても積める（重複）。
  action enqueueWith(f: int): bool = all {
    liveFeeds(s.subs).contains(f),
    not(s.fetch.get(f).gone),
    s.now >= s.fetch.get(f).nextAt,
    s' = { ...s, queue: s.queue.union(Set(f)), event: "enqueue" }
  }
  action enqueue = nondet f = FEEDS.oneOf() enqueueWith(f)

  // consumer が取得権を取れない（期限前・解除済み・410 済み）: 何もせず ack する。
  // keep = true は ack 喪失による再配送（メッセージが残る）。
  action skipWith(f: int, keep: bool): bool = all {
    s.queue.contains(f),
    val fs = s.fetch.get(f)
    not(liveFeeds(s.subs).contains(f) and not(fs.gone) and s.now >= fs.nextAt),
    s' = { ...s, queue: if (keep) s.queue else s.queue.exclude(Set(f)), skipped: s.skipped + 1,
                 event: "skip" }
  }
  action skip = nondet f = FEEDS.oneOf() nondet k = Set(true, false).oneOf() skipWith(f, k)

  // consumer が取得権を取って取得する。keep = true は処理後の ack 喪失（再配送される）。
  action deliverWith(f: int, outcome: str, keep: bool): bool = all {
    s.queue.contains(f),
    fetchWith(f, outcome, if (keep) s.queue else s.queue.exclude(Set(f)))
  }
  action deliver = nondet f = FEEDS.oneOf() nondet o = Set("new", "same", "limited", "gone").oneOf()
    nondet k = Set(true, false).oneOf() deliverWith(f, o, k)

  // 取得本体（取得権の判定を含む）。登録直後の検証取得もこの経路（初回は nextAt = 0 なので取れる）。
  // outcome: new = 200（新着 1 件）, same = 304, limited = 429, gone = 410
  action fetchWith(f: int, outcome: str, q: Set[int]): bool = all {
    liveFeeds(s.subs).contains(f),
    val fs = s.fetch.get(f)
    all {
      not(fs.gone),
      s.now >= fs.nextAt,                                  // 取得権 = 条件付き UPDATE。Retry-After と最小間隔
      outcome != "same" or fs.validator,                   // 304 は条件付き GET にしか返らない
      val fresh = IDX.map(i => (f, i)).exclude(s.arrived)
      all {
        outcome != "new" or fresh.size() > 0,
        val polite = s.politeOk and s.now - fs.last >= MIN_GAP
        val base = max2(fs.nextAt, s.now + MIN_GAP)
        if (outcome == "new")
          nondet e = fresh.oneOf()
          s' = { ...s, arrived: s.arrived.union(Set(e)), rev: s.rev + 1, politeOk: polite, queue: q,
                       fetch: s.fetch.set(f, { ...fs, validator: true, last: s.now, nextAt: base }),
                       event: "fetch200" }
        else if (outcome == "same")
          s' = { ...s, politeOk: polite, queue: q,
                       fetch: s.fetch.set(f, { ...fs, last: s.now, nextAt: base }), event: "fetch304" }
        else if (outcome == "limited")
          s' = { ...s, politeOk: polite, queue: q,
                       fetch: s.fetch.set(f, { ...fs, last: s.now, nextAt: max2(base, s.now + RETRY) }),
                       event: "fetch429" }
        else
          s' = { ...s, politeOk: polite, queue: q,
                       fetch: s.fetch.set(f, { ...fs, last: s.now, gone: true }), event: "fetch410" }
      }
    }
  }
  // 登録 API 内の検証取得（Queue を通らない）
  action fetchNow(f: int, outcome: str): bool = fetchWith(f, outcome, s.queue)

  // ---- 端末の画面 ----

  // 記事を開くと既読操作を作る（自動既読）
  def opFor(d: int, e: Entry, read: bool): Op = { d: d, n: dev(d).nextN, e: e, read: read, t: s.now }

  action openWith(d: int, e: Entry): bool = all {
    dev(d).screen == "List",
    dev(d).entries.contains(e),
    dev(d).nextN < MAX_OPS,
    val o = opFor(d, e, true)
    s' = { ...s,
      devs: s.devs.set(d, { ...dev(d), screen: "Article", current: e, reads: dev(d).reads.set(e, true),
                            pending: dev(d).pending.append(o), nextN: dev(d).nextN + 1 }),
      issued: s.issued.union(Set(o)), readTargets: s.readTargets.union(Set(e)), event: "open" }
  }
  action open = nondet d = DEVS.oneOf() all {
    dev(d).entries.size() > 0,
    nondet e = dev(d).entries.oneOf() openWith(d, e)
  }

  // 記事画面の行内ボタン「未読に戻す」/「既読にする」（確認なし）
  action toggleWith(d: int, read: bool): bool = all {
    dev(d).screen == "Article",
    dev(d).nextN < MAX_OPS,
    val e = dev(d).current
    val o = opFor(d, e, read)
    s' = { ...s,
      devs: s.devs.set(d, { ...dev(d), reads: dev(d).reads.set(e, read),
                            pending: dev(d).pending.append(o), nextN: dev(d).nextN + 1 }),
      issued: s.issued.union(Set(o)),
      readTargets: if (read) s.readTargets.union(Set(e)) else s.readTargets, event: "toggle" }
  }
  action toggle = nondet d = DEVS.oneOf() nondet r = Set(true, false).oneOf() toggleWith(d, r)

  action backWith(d: int): bool = all {
    dev(d).screen != "List",
    s' = { ...s, devs: s.devs.set(d, { ...dev(d), screen: "List", current: noEntry }), event: "back" }
  }
  action back = nondet d = DEVS.oneOf() backWith(d)

  action feedsWith(d: int): bool = all {
    dev(d).screen == "List",
    s' = { ...s, devs: s.devs.set(d, { ...dev(d), screen: "Feeds" }), event: "feeds" }
  }
  action feeds = nondet d = DEVS.oneOf() feedsWith(d)

  // 「このフィードをすべて既読」: 端末の写しにある未読だけが対象（1 件ずつの操作にする）
  action markAllWith(d: int, f: int): bool = all {
    dev(d).screen == "List",
    val targets = dev(d).entries.filter(e => e._1 == f and not(dev(d).reads.get(e)))
    all {
      targets.size() > 0,
      dev(d).nextN + targets.size() <= MAX_OPS,
      // 決定的な順に操作を作る
      val ordered = IDX.fold(List(), (acc, i) => if (targets.contains((f, i))) acc.append((f, i)) else acc)
      val ops = ordered.foldl(List(), (acc, e) =>
        acc.append({ d: d, n: dev(d).nextN + acc.length(), e: e, read: true, t: s.now }))
      s' = { ...s,
        devs: s.devs.set(d, { ...dev(d),
          reads: dev(d).reads.keys().mapBy(e => if (targets.contains(e)) true else dev(d).reads.get(e)),
          pending: dev(d).pending.concat(ops), nextN: dev(d).nextN + ops.length() }),
        issued: s.issued.union(elems(ops)), readTargets: s.readTargets.union(targets), event: "markAll" }
    }
  }
  action markAll = nondet d = DEVS.oneOf() nondet f = FEEDS.oneOf() markAllWith(d, f)

  // ---- 同期 ----

  // サーバーの受理: id 重複は捨てる。購読解除済みフィードの記事への操作は dropped。
  // それ以外は applied に入れ、LWW で勝てばレジスタを更新し rev を 1 進める。
  def acceptAll(p: List[Op]): (Entry -> Stamp, int, Set[Op], Set[Op]) =
    p.foldl((s.reg, s.rev, s.applied, s.dropped), (acc, o) =>
      if (acc._3.exists(x => oid(x) == oid(o)) or acc._4.exists(x => oid(x) == oid(o))) acc
      else if (not(liveFeeds(s.subs).contains(o.e._1))) (acc._1, acc._2, acc._3, acc._4.union(Set(o)))
      else if (acc._1.keys().contains(o.e) and not(newer(stampOf(o), acc._1.get(o.e))))
        (acc._1, acc._2, acc._3.union(Set(o)), acc._4)
      else (acc._1.put(o.e, stampOf(o)), acc._2 + 1, acc._3.union(Set(o)), acc._4))

  // 送ったが応答を失った（タイムアウト）。端末は pending を残す。
  action pushLostWith(d: int): bool = all {
    dev(d).pending.length() > 0,
    val r = acceptAll(dev(d).pending)
    s' = { ...s, reg: r._1, rev: r._2, applied: r._3, dropped: r._4, event: "pushLost" }
  }
  action pushLost = nondet d = DEVS.oneOf() pushLostWith(d)

  // 同期: List / Feeds 画面でだけ。送信 → 受理 → 差分（ここでは丸ごと）を取り直す。
  action syncWith(d: int): bool = all {
    dev(d).screen != "Article",
    val r = acceptAll(dev(d).pending)
    val vis = visible(s.subs, s.arrived)
    s' = { ...s, reg: r._1, rev: r._2, applied: r._3, dropped: r._4,
      devs: s.devs.set(d, { ...dev(d), feeds: liveFeeds(s.subs), entries: vis,
                            reads: vis.mapBy(e => isRead(r._1, e)), localRev: r._2, pending: List() }),
      event: "sync" }
  }
  action sync = nondet d = DEVS.oneOf() syncWith(d)

  action step_ = any {
    tick, subscribe, unsubscribe, enqueue, skip, deliver, open, toggle, back, feeds, markAll, pushLost, sync
  }

  // ---- 不変条件 ----

  // 1. 礼儀: 同じフィードへの取得は最小間隔をあけ、Retry-After を守った（politeOk は破れたら戻らない）
  val polite = s.politeOk
  // 2. 操作は失われない: 未送信か、受理済みか、解除済みフィードとして捨てたか
  val noLostOp = s.issued.forall(o =>
    DEVS.exists(d => elems(dev(d).pending).contains(o)) or s.applied.contains(o) or s.dropped.contains(o))
  // 3. 重複受理なし: 同じ id の操作が applied/dropped に二重に入らない
  val uniqueOps = s.applied.union(s.dropped).forall(a =>
    s.applied.union(s.dropped).forall(b => oid(a) == oid(b) implies a == b))
  // 4. LWW: レジスタは、その記事への受理済み操作のうち (t, 端末, 連番) 最大のもの
  val lwwHolds = s.reg.keys().forall(e =>
    val ops = s.applied.filter(o => o.e == e)
    ops.exists(o => stampOf(o) == s.reg.get(e) and ops.forall(x => x == o or newer(stampOf(o), stampOf(x)))))
  // 5. すべて既読は未来に及ばない: サーバーで既読の記事は、必ず誰かが read=true の操作をした記事
  val readNeedsOp = s.reg.keys().forall(e => s.reg.get(e).read implies s.readTargets.contains(e))
  // 6. 収束: 未送信がなく最新版まで同期した端末は、購読・記事・既読がサーバーと一致
  val converged = DEVS.forall(d =>
    (dev(d).pending.length() == 0 and dev(d).localRev == s.rev) implies all {
      dev(d).feeds == liveFeeds(s.subs),
      dev(d).entries == visible(s.subs, s.arrived),
      dev(d).entries.forall(e => dev(d).reads.get(e) == isRead(s.reg, e))
    })
  // 7. 画面は 3 種だけ（確認ダイアログの状態がない）
  val noModal = DEVS.forall(d => Set("List", "Article", "Feeds").contains(dev(d).screen))
  // 8. 開いている記事は端末の写しにある（同期が読書中の記事を消さない）
  val articleLocal = DEVS.forall(d => dev(d).screen != "Article" or dev(d).entries.contains(dev(d).current))
  // 9. 解除済みフィードの記事は、最新まで同期した端末に見えない
  val unsubscribedHidden = DEVS.forall(d => dev(d).localRev == s.rev implies
    dev(d).entries.forall(e => liveFeeds(s.subs).contains(e._1)))

  val all_ = and {
    polite, noLostOp, uniqueOps, lwwHolds, readNeedsOp,
    converged, noModal, articleLocal, unsubscribedHidden
  }

  // 到達可能性の確認用（違反するのが正しい）
  val witnessCrossDeviceUnread =    // Web で既読 → モバイルで未読に戻す、が両方受理された状態
    not(s.applied.exists(a => s.applied.exists(b =>
      a.e == b.e and a.d != b.d and a.read and not(b.read) and s.reg.keys().contains(a.e) and not(s.reg.get(a.e).read))))

  // ---- シナリオテスト ----

  // 購読 → 取得 → Web で同期して開く（既読）→ モバイルが同期すると既読
  run readSyncsAcrossDevicesTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "new"))
      .then(syncWith(1)).then(syncWith(2))
      .then(nondet e = dev(1).entries.oneOf() openWith(1, e)).then(backWith(1)).then(syncWith(1))
      .then(syncWith(2))
      .expect(dev(2).entries.forall(e => dev(2).reads.get(e)) and dev(2).entries.size() == 1)

  // 同じ URL を 2 回購読しても 1 件
  run duplicateSubscribeTest =
    init.then(subscribeWith(1)).then(subscribeWith(1))
      .expect(s.lastSub == "duplicate" and s.rev == 1)

  // Queue の重複配送: 1 回目で取得し、残ったメッセージは期限前なので取得せず捨てる
  run duplicateDeliveryTest =
    init.then(subscribeWith(1)).then(enqueueWith(1)).then(deliverWith(1, "new", true))
      .then(skipWith(1, false))
      .expect(s.arrived.size() == 1 and s.skipped == 1 and s.queue.size() == 0 and s.politeOk)
  run duplicateDeliveryCannotRefetchTest =
    init.then(subscribeWith(1)).then(enqueueWith(1)).then(deliverWith(1, "new", true))
      .then(deliverWith(1, "new", false)).fail()
  // 解除後に残ったメッセージは取得しない
  run unsubscribedMessageSkippedTest =
    init.then(subscribeWith(1)).then(enqueueWith(1)).then(unsubscribeWith(1))
      .then(skipWith(1, false)).expect(s.arrived.size() == 0 and s.queue.size() == 0)

  // 304 は記事を変えない。条件付きでない最初の取得に 304 は来ない
  run notModifiedTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "new")).then(tick).then(tick).then(fetchNow(1, "same"))
      .expect(s.arrived.size() == 1 and s.rev == 2)
  run no304WithoutValidatorTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "same")).fail()

  // 最小間隔より早い再取得はできない
  run minGapTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "new")).then(tick).then(fetchNow(1, "new")).fail()

  // 429 の後は Retry-After まで取得しない
  run retryAfterTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "limited")).then(tick).then(tick).then(fetchNow(1, "new")).fail()
  run retryAfterThenOkTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "limited")).then(tick).then(tick).then(tick)
      .then(fetchNow(1, "new")).expect(s.arrived.size() == 1 and s.politeOk)

  // 410 の後は取得しない
  run goneTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "gone")).then(tick).then(tick).then(fetchNow(1, "new")).fail()

  // 応答を失った送信を再送しても二重受理されない
  run retryPushTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "new")).then(syncWith(1))
      .then(nondet e = dev(1).entries.oneOf() openWith(1, e)).then(pushLostWith(1)).then(backWith(1))
      .then(syncWith(1))
      .expect(s.applied.size() == 1 and dev(1).pending.length() == 0 and s.rev == 3)

  // オフラインで Web が既読 → その後モバイルが未読に戻す → Web が後から送っても未読（時刻が新しい方が勝つ）
  run laterUnreadWinsTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "new")).then(syncWith(1)).then(syncWith(2))
      .then(nondet e = dev(1).entries.oneOf() openWith(1, e)).then(backWith(1))
      .then(tick)
      .then(nondet e = dev(2).entries.oneOf() openWith(2, e)).then(toggleWith(2, false)).then(backWith(2))
      .then(syncWith(2)).then(syncWith(1)).then(syncWith(2))
      .expect(s.arrived.forall(e => not(isRead(s.reg, e))) and dev(1).entries.forall(e => not(dev(1).reads.get(e))))

  // すべて既読の後に届いた新着は未読のまま
  run markAllKeepsNewUnreadTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "new")).then(syncWith(1))
      .then(markAllWith(1, 1)).then(tick).then(tick).then(fetchNow(1, "new")).then(syncWith(1))
      .expect(s.arrived.size() == 2 and dev(1).entries.filter(e => not(dev(1).reads.get(e))).size() == 1)

  // 購読解除前に作った既読操作は、解除後の同期で捨てられ、記事も見えなくなる
  run unsubscribeDropsOpsTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "new")).then(syncWith(2))
      .then(nondet e = dev(2).entries.oneOf() openWith(2, e)).then(backWith(2))
      .then(unsubscribeWith(1)).then(syncWith(2))
      .expect(s.dropped.size() == 1 and dev(2).entries.size() == 0)

  // 記事を読んでいる間は同期できない（一覧が並び替わらない）
  run noSyncWhileReadingTest =
    init.then(subscribeWith(1)).then(fetchNow(1, "new")).then(syncWith(1))
      .then(nondet e = dev(1).entries.oneOf() openWith(1, e)).then(syncWith(1)).fail()
}
