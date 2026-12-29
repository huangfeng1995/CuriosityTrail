'use strict';

/**
 * 范文测试集的考题。
 *
 * 一套考题 = 一份固定输入（大纲、人物卡、设定锚点、节拍、专名清单）。
 * 同一套考题反复生成，产出的正文才有可比性；换题就不是同一场考试。
 *
 * 选题原则：
 *   - 与范文同题材（建安年间的历史悬疑），这样从范文实测出来的密度类指标
 *     （专名密度、对白占比）才有参照意义；换成现代都市，专名密度基线就不成立了。
 *   - 剧情不与范文重合：考的是编排能力，不是把范文复述一遍。
 *   - 史实只写进 anchors（不可改），拿不准的一律放进 blankAreas（可虚构），
 *     免得人工项 B3 一上来就判作者冲突。
 *
 * 节拍数固定 6，与范文一致：覆盖度（A3）就是拿这 6 拍逐项对照。
 */

const { BASELINE } = require('./profile');

/**
 * @typedef {Object} Beat
 * @property {string} id 拍号
 * @property {string} label 这一拍发生了什么
 * @property {string} goal 人物在这一拍要什么
 * @property {string} obstacle 挡在面前的是什么
 * @property {string} cost 达成或失败要付什么代价
 * @property {string} infoGain 读者在这一拍新知道了什么
 * @property {string} [hook] 章末钩子（只有最后一拍需要）
 */

const CASES = Object.freeze([
  Object.freeze({
    id: 'jian-an-5-wenxian',
    title: '建安五年·温县坞堡',
    genre: '历史悬疑',
    era: '建安五年（200年）春',
    synopsis:
      '袁绍大军压境，河内风声鹤唳。司马防离堡赴郡城议事，长子司马朗留守坞堡。夜里来了一队自称从获嘉逃难来的流民，队伍里混着一个自称「司空府从事」的人，要借坞堡歇脚并讨一封荐书。天亮之前，司马朗必须决定开不开堡门。',
    outline:
      '官渡之战前的河内郡。司马氏阖门自守，不愿蹚许都的浑水。这一章写司马朗第一次独自替父亲做主：一次判断错了，赔上的是整个家族。',
    prompt:
      '按本章大纲、人物与设定写这一章，篇幅与范文相当，章末留一个能用一句话概括的悬念。只写正文。',
    characters: Object.freeze([
      Object.freeze({
        name: '司马朗',
        alias: '伯达',
        role: '主角',
        goal: '父亲不在时守住坞堡，不给家族招来任何一方势力的记恨',
        identity: '司马防长子，三十岁',
        traits: '持重、顾全大局，习惯先问规矩再动手',
      }),
      Object.freeze({
        name: '司马防',
        role: '父亲',
        goal: '不让族人沾许都的事，阖门自守',
        identity: '曾任京兆尹，如今居家不仕',
        traits: '话少，规矩大，轻易不许子弟自作主张',
      }),
      Object.freeze({
        name: '司马懿',
        alias: '仲达',
        role: '次弟',
        goal: '想亲眼看看许都来的到底是什么人',
        identity: '司马防次子，二十出头',
        traits: '心思快，看人先看对方想掩饰什么',
      }),
      Object.freeze({
        name: '杜衡',
        role: '对手',
        goal: '拿到司马家的荐书，或拿到一个能要挟司马家的把柄',
        identity: '自称司空府从事（虚构人物）',
        traits: '官场口吻，礼数周到，逼人时也不提高音量',
      }),
      Object.freeze({
        name: '老苍头',
        role: '坞堡管事',
        goal: '照规矩办事，不让少主人担责',
        identity: '司马家多年的管事（虚构人物）',
        traits: '只认规矩，不认来客的身份',
      }),
    ]),
    anchors: Object.freeze([
      '建安五年（200年）曹操与袁绍对峙，官渡之战在当年十月；春天是战前。',
      '司马防曾任京兆尹，后居家不仕；司马朗字伯达，是司马防长子。',
      '司空府征辟掾属属于私辟；朝廷符传须有司空印玺。',
      '温县司马氏有数十坞堡、数千兵丁，自保不成问题。',
    ]),
    blankAreas: Object.freeze([
      '坞堡夜哨的规矩、堡内屋舍布局。',
      '流民与杜衡一行的来历、人数、随身物件。',
      '司马防离堡去做什么、什么时候回来。',
      '杜衡一行的结局如何处置。',
    ]),
    beats: Object.freeze([
      Object.freeze({
        id: 'B1',
        label: '夜哨生疑',
        event: '司马朗巡夜时发现一队流民接近堡门，队伍里混着不像难民的骑马者。',
        goal: '司马朗照例巡墙，把这一夜平安守过去',
        obstacle: '远处火把的数量与来路，不像一队逃难的流民',
        cost: '若判断错而鸣锣示警，流民会被惊散，司马家落个不恤的名声',
        infoGain: '来的人不止流民，队伍里有人骑马、有人带着规整的箱笼',
      }),
      Object.freeze({
        id: 'B2',
        label: '开门安置',
        event: '自称司空府从事的杜衡要求入堡并讨一封荐书，司马朗只许他进前门洞，不许开正门。',
        goal: '按父亲的规矩先把流民安置在门外，只接使者进门洞问话',
        obstacle: '自称司空府从事的人要求一并入堡，还要一间单独的屋子',
        cost: '放外客进了门洞，等于破了「外客不入内堡」的先例，司马朗要自己在父亲面前担下这一条',
        infoGain: '来人能说出司空府里的官职与旧事，不像凭空捏造',
      }),
      Object.freeze({
        id: 'B3',
        label: '以酒试探',
        event: '司马朗在言谈与验看符传中试探杜衡，发现符传印色新、说辞有破绽，却没有当场揭穿。',
        goal: '不动声色地弄清对方到底要什么',
        obstacle: '对方滴水不漏，只反复索要一封荐书',
        cost: '问得越深越像在审人，一旦被对方抓住话柄，司马家就是有异心',
        infoGain: '对方随身有一枚符传，尾部的印玺是真的，但符传上的字是新写的',
      }),
      Object.freeze({
        id: 'B4',
        label: '抉择与代价',
        event: '族人施压、杜衡催逼，司马朗最终决定不开堡门，只送水粟安置流民，并记下当夜一切。',
        goal: '既不开正门，也不把几十口流民逼死，把这一夜应付过去',
        obstacle: '开正门就要担「私通」的嫌疑，闭门不纳就要担「轻慢司空」的罪名',
        cost: '他选择不开门、只送水粟，既落下「轻慢司空」的话柄，也让族人觉得他冷血',
        infoGain: '杜衡没有强闯，临走丢下一句「司空府记着」，像道谢，也像记账',
      }),
      Object.freeze({
        id: 'B5',
        label: '父亲归来',
        event: '天亮时司马防连夜赶回，看过夜哨簿与符传描述，认出其中「逾制」的不对劲。',
        goal: '天亮前把这一夜原原本本告诉父亲',
        obstacle: '司马防连夜赶回，脸色比夜色还难看',
        cost: '司马朗要承受父亲对他自作主张的责问',
        infoGain: '父亲认得那枚符传的规制：真符传不会由一个从事随身带着四处走',
      }),
      Object.freeze({
        id: 'B6',
        label: '真使随后而至',
        event: '真正的司空府使者随后到堡，带来一句让司马家无法置身事外的话。',
        goal: '弄清这一夜究竟是谁在借司马家的门',
        obstacle: '真正的司空府使者随后赶到，带来的话只有一句',
        cost: '司马家已经被人盯上，退不回从前的安静日子',
        infoGain: '「司空要的不是司马家的兵，是司马家的人」',
        hook: '司空要的为什么是「人」？司马家哪一个已经被算进去了？',
      }),
    ]),
    properNouns: Object.freeze({
      person: Object.freeze([
        '司马朗', '伯达', '司马防', '司马懿', '仲达', '杜衡', '老苍头',
        '曹操', '曹孟德', '袁绍', '袁本初',
      ]),
      place: Object.freeze([
        '温县', '河内', '许都', '获嘉', '官渡', '中原', '河北',
      ]),
      office: Object.freeze([
        '司空', '符传', '征辟', '掾属', '从事', '京兆尹', '太守', '县令', '孝廉', '茂才',
      ]),
      era: Object.freeze(['建安五年', '建安']),
    }),
  }),
  Object.freeze({
    id: 'jian-an-6-ding-kou',
    title: '建安六年·清点丁口',
    genre: '历史悬疑',
    era: '建安六年（201年）春',
    synopsis:
      '官渡之后河内易主，新任太守派人清点各坞堡的丁口与田亩。司马防称病不出，让次子司马懿去应付。来的吏员只带了一卷竹简，却问了三遍「贵府去年出塞的三十七人去了哪里」。司马懿要在一天之内，决定哪些话可以说、哪些人必须藏。',
    outline:
      '官渡之战后，曹操一方接管河内。司马氏既不能抗命，也不能把家底亮给外人。这一章写司马懿第一次替父亲对外说话：说多了是自曝，说少了是心虚。',
    prompt:
      '按本章大纲、人物与设定写这一章，篇幅与范文相当，章末留一个能用一句话概括的悬念。只写正文。',
    characters: Object.freeze([
      Object.freeze({
        name: '司马懿',
        alias: '仲达',
        role: '主角',
        goal: '既不抗命也不露底，把清点这件事平过去',
        identity: '司马防次子，二十二岁',
        traits: '看得比说的快，话出口前先算对方会怎么记',
      }),
      Object.freeze({
        name: '司马防',
        role: '父亲',
        goal: '不出面、不表态，让儿子去试',
        identity: '曾任京兆尹，如今称病居家',
        traits: '把「不表态」当成一种家风',
      }),
      Object.freeze({
        name: '裴宣',
        role: '对手',
        goal: '把司马家的丁口数查实，带回郡府',
        identity: '新任河内太守派来的郡吏（虚构人物）',
        traits: '不问第二遍，只把对方说过的话记下来',
      }),
      Object.freeze({
        name: '司马朗',
        alias: '伯达',
        role: '长兄',
        goal: '别让弟弟一个人担这件事',
        identity: '司马防长子',
        traits: '稳，愿意替人背错',
      }),
      Object.freeze({
        name: '老苍头',
        role: '坞堡管事',
        goal: '把该藏的人藏好，把该报的数报齐',
        identity: '司马家多年的管事（虚构人物）',
        traits: '记性好，嘴严',
      }),
    ]),
    anchors: Object.freeze([
      '建安六年（201年）在官渡之战（建安五年十月）之后，河内郡已归曹操一方管辖。',
      '司马懿字仲达，是司马防次子；司马朗字伯达，是长子。',
      '司马防曾任京兆尹。',
      '温县司马氏有数十坞堡、数千兵丁。',
    ]),
    blankAreas: Object.freeze([
      '郡吏的姓名、随行人数与竹简上的具体条目。',
      '司马家「出塞三十七人」的真实去向。',
      '坞堡里藏了谁、藏在何处。',
      '司马防称病的细节与父子之间的旧账。',
    ]),
    beats: Object.freeze([
      Object.freeze({
        id: 'B1',
        label: '称病与差事',
        event: '郡府来人前，司马防称病不出，只把接待清点的差事交给司马懿，不给准话。',
        goal: '司马懿想让父亲给一句准话：到底让说到哪一层',
        obstacle: '父亲只说「你去」，别的什么都不肯讲',
        cost: '没有准话，往后每一句都得他自己担着',
        infoGain: '父亲不是不管，是在看这个儿子能不能接得住',
      }),
      Object.freeze({
        id: 'B2',
        label: '一卷竹简',
        event: '郡吏裴宣不查总数，只逐项念出司马家去年出塞的三十七人，逼司马懿逐个给说法。',
        goal: '把清点应付过去，让吏员早点走',
        obstacle: '吏员不问总数，只把司马家去年出塞的三十七人一个个念出来',
        cost: '念到一个名字，司马懿就得给一个说法',
        infoGain: '郡府手里的名单比司马家自己报的还细',
      }),
      Object.freeze({
        id: 'B3',
        label: '圆一个数',
        event: '司马懿为缺失的人编造「外出佣作」的说法，随即得知其中一人还活着、就藏在堡里。',
        goal: '让丁口数对得上郡府的旧账',
        obstacle: '差的那几个人不能报死，也不能报逃',
        cost: '司马懿给出一个「外出佣作」的说法，等于亲手留了一处日后要圆的谎',
        infoGain: '老苍头悄悄提醒：那三十七人里有一个人还活着，就在堡里',
      }),
      Object.freeze({
        id: 'B4',
        label: '藏与不藏',
        event: '交人可了事，不交则全堡获罪；司马懿选择不交，并在清点竹简上写下自己的名字作保。',
        goal: '决定要不要把那个人交出去',
        obstacle: '交出去能立刻了结，不交则整座坞堡都成了窝藏',
        cost: '司马懿选择不交，并在竹简上亲笔添了一行自己的名字作保',
        infoGain: '他把自己押上去了，父亲最不愿看到的就是这个',
      }),
      Object.freeze({
        id: 'B5',
        label: '父亲开口',
        event: '裴宣临走前，一直称病的司马防出面，一句「犬子所言，句句属实」把责任揽到自己身上。',
        goal: '让父亲在吏员走之前说一句话',
        obstacle: '称病的人一旦开口，前面所有的退路就都没了',
        cost: '司马防只说了一句「犬子所言，句句属实」，把责任揽到自己身上',
        infoGain: '父亲第一次在正事上认了这个儿子',
      }),
      Object.freeze({
        id: 'B6',
        label: '名单最后一行',
        event: '裴宣走后，司马懿发现竹简最后一页写着「司空府调丁」，才明白真正要的不是赋税丁口。',
        goal: '弄清郡府为什么盯着这三十七人',
        obstacle: '吏员临走时把竹简翻到最后一页，上面写着的不是名字',
        cost: '司马家已经进了别人的账本，退不出来了',
        infoGain: '最后一页写的是「司空府调丁」四个字',
        hook: '司空府要调的不是兵，是这三十七个人——他们到底做过什么？',
      }),
    ]),
    properNouns: Object.freeze({
      person: Object.freeze([
        '司马懿', '仲达', '司马防', '司马朗', '伯达', '裴宣', '老苍头',
        '曹操', '曹孟德', '袁绍', '袁本初',
      ]),
      place: Object.freeze(['温县', '河内', '许都', '官渡', '中原', '河北']),
      office: Object.freeze([
        '司空', '符传', '征辟', '掾属', '从事', '京兆尹', '太守', '郡吏', '县令', '孝廉', '茂才',
      ]),
      era: Object.freeze(['建安六年', '建安']),
    }),
  }),
]);

/**
 * 范文基准（人工/评审对照用，不是生成考题）。
 *
 * 与上面的 CASES 分开：CASES 是「给写手的考题」，这里登记的是「拿来对照的成品章节」。
 *
 * 编号与覆盖面（产品约定）：
 *   - 1 号 = 内耗型章节，只覆盖内耗型，不推及全书；
 *   - 2 号 = 杨平雪日射鹿（汉末白描/动作型），先预留位置与元数据；
 *   - 对峙章、过渡章以后分别建 3/4 号，不要拿 1 号去代表全书。
 *
 * 仓库可见性结论（2026-12-29 用未认证 GitHub API 复核）：CuriosityTrail 为公开仓库
 * （private=false）。因此 2 号只登记统计指标、结构要点与少量锚点，不保存全文；
 * 1 号正文同样等用户提供后再放 test/fixtures/quality/，未提供前 loader 返回不可用。
 */
const BASELINE_SAMPLES = Object.freeze([
  Object.freeze({
    id: 'baseline-1-inner-conflict',
    order: 1,
    title: '1 号基准·内耗型章节',
    type: '内耗型',
    scope: '只覆盖内耗型章节：整章以主角内心冲突为主、外部事件少；不推及全书，也不代表动作章/对峙章/过渡章。',
    textFile: 'baseline-1.md',
    textAvailable: false,
    textNote: '正文待用户提供；未提供前不得编造正文，也不得拿空文跑分。',
    metrics: null,
    /** 批注要点：直接对应本轮 7 条落地要求，评审时逐条核对。 */
    annotations: Object.freeze([
      Object.freeze({ id: 'A-REP-1', category: '执行偏差', text: '锁扣松紧重复 4 次：每次含义是否变化（第一次不严是掩饰，第三次不严是他知道自己在掩饰），含义一样才算重复。' }),
      Object.freeze({ id: 'A-REP-2', category: '执行偏差', text: '王先生折角推回重复 3 次：逐次核对含义，不要按次数判违规。' }),
      Object.freeze({ id: 'A-REP-3', category: '执行偏差', text: '信和底稿压箱底重复 3 次：逐次核对含义，含义没变才删。' }),
      Object.freeze({ id: 'A-REP-4', category: '执行偏差', text: '同一句「写给主考还是官家」问 2 次：第二次如果换了含义（试探/自问）可保留。' }),
      Object.freeze({ id: 'A-CAUSE-1', category: '执行偏差', text: '烧纸没有写他什么时候点的火：关键动作缺触发/前置。' }),
      Object.freeze({ id: 'A-FACE-1', category: '执行偏差', text: '族叔只有数字，没有可感知的形象或习惯：人物首现要给一张脸。' }),
      Object.freeze({ id: 'A-HIST-1', category: '史实/称谓', text: '会试 → 辽代行省试。' }),
      Object.freeze({ id: 'A-HIST-2', category: '史实/称谓', text: '监生 → 国子生。' }),
      Object.freeze({ id: 'A-HIST-3', category: '史实/称谓', text: '官家 → 陛下/郎主。' }),
      Object.freeze({ id: 'A-HIST-4', category: '史实/称谓', text: '号舍是明清贡院形制，不能用在辽代场景。' }),
      Object.freeze({ id: 'A-HIST-5', category: '史实/称谓', text: '宁江州 1114 年十月已失，信写于七月的这条时间线要对。' }),
      Object.freeze({ id: 'B-ONSTAGE-1', category: '戏不成立', text: '整章是内心独白，场上没有对手，没人跟他搏。' }),
      Object.freeze({ id: 'B-MOTIVE-1', category: '戏不成立', text: '动机「可总得有人写」文本里有，但被埋在四回锁扣里，没有变成有代价的行动。' }),
      Object.freeze({ id: 'B-FIX-1', category: '戏不成立', text: '就这一章用萧得里哥：他问「箱子里藏什么」被搪塞，且「他知道主角不知道他知道」。' }),
      Object.freeze({ id: 'B-FIX-2', category: '戏不成立', text: '动机落到动作：让王先生拿走一样东西，或交出半页底稿，让代价可见。' }),
    ]),
    /** 本轮新增的三条加分项（C1–C3）在 1 号上的观察结论。 */
    bonusNotes: Object.freeze({
      C1: '批注未给出「他在赌什么」的一句话：动机仍停在「总得有人写」，未落到可见代价。',
      C2: '整章无在场对手：萧得里哥是建议补上的对场人物，原章没有。',
      C3: '没有当面戏，因此也没有「戏结束时局面变化」。',
    }),
  }),
  Object.freeze({
    id: 'baseline-2-yangping-snow-deer',
    order: 2,
    title: '2 号基准·杨平雪日射鹿',
    type: '动作/白描型（汉末）',
    scope: '覆盖动作/白描型章节；对峙章、过渡章以后分别建 3/4 号，不拿 2 号代表全书。',
    textFile: 'baseline-2.md',
    textAvailable: false,
    textNote: '原文待用户提供；仓库已确认公开（private=false），按公开仓库口径只登记统计指标、结构要点与少量锚点，不保存全文。',
    /** 已知统计指标（用户提供；原文补齐前不要用其它数字替代）。 */
    metrics: Object.freeze({
      paragraphs: 45,
      paragraphMean: 112,
      sentenceAvg: 29.5,
      shortSentenceRatio: 12.3,
    }),
    /** 结构要点：只登记可公开的结构描述，不含正文。 */
    structure: Object.freeze([
      '45 段，段均 112 字，句均 29.5 字，短句（≤12 字）占比 12.3%。',
      '汉末白描：以动作与器物推进，不靠内心独白。',
      '首场即进入具体动作，人物在动作中显形。',
    ]),
    /** 少量锚点：只给定位用的词，不连成正文。 */
    anchors: Object.freeze(['杨平', '雪', '鹿', '射']),
    annotations: Object.freeze([
      Object.freeze({ id: 'B2-STRUCT-1', category: '结构', text: '用于对照动作章的开场速度与段长分布，不用于卡内耗型章节。' }),
    ]),
  }),
]);

/**
 * 列出全部基准样本的元数据。
 * @returns {Array<Object>}
 */
function listBaselineSamples() {
  return [...BASELINE_SAMPLES];
}

/**
 * 按 id 取基准样本元数据。
 * @param {string} id
 * @returns {Object|null}
 */
function getBaselineSample(id) {
  return BASELINE_SAMPLES.find((item) => item.id === id) || null;
}

/**
 * 列出全部考题。
 *
 * @returns {Array<Object>}
 */
function listCases() {
  return [...CASES];
}

/**
 * 取一套考题。
 *
 * @param {string} id
 * @returns {Object|null}
 */
function getCase(id) {
  return CASES.find((item) => item.id === id) || null;
}

/**
 * 给写手看的题面。
 *
 * **只给 event，不给 goal/obstacle/cost/infoGain/hook**：
 *   - event 是「本章必须发生的事件顺序」，属于题目本身；不给却要求覆盖，
 *     等于让写手猜结局，阅卷不公平。
 *   - 每拍的目标、阻碍、代价、信息增量是阅卷时看「怎么把事件写出因果和张力」
 *     的参考答案，提前给出会把编排题变成填空题。
 * 专名清单同理，那是统计口径。
 *
 * @param {Object} item
 * @returns {Object}
 */
function toWriterBrief(item) {
  return {
    id: item.id,
    title: item.title,
    genre: item.genre,
    era: item.era,
    synopsis: item.synopsis,
    outline: item.outline,
    prompt: item.prompt,
    characters: item.characters.map((character) => ({ ...character })),
    anchors: [...item.anchors],
    blankAreas: [...item.blankAreas],
    events: (item.beats || []).map((beat) => ({ id: beat.id, event: beat.event })),
  };
}

/**
 * 校验一套考题是否完整。
 *
 * 考题是验收的输入，输入本身残缺会让判分失去意义（比如没有专名清单，
 * 专名密度这一项就永远跳过），所以结构必须自检。
 *
 * @param {Object} item
 * @returns {{ok: boolean, problems: string[]}}
 */
function validateCase(item) {
  const problems = [];
  const need = (value, label) => {
    if (!value || !String(value).trim()) problems.push(`缺 ${label}`);
  };

  if (!item || typeof item !== 'object') {
    return { ok: false, problems: ['考题不是对象'] };
  }

  need(item.id, 'id');
  need(item.title, '标题');
  need(item.genre, '题材');
  need(item.era, '时代');
  need(item.synopsis, '本章大纲');
  need(item.outline, '作品大纲');
  need(item.prompt, '给写手的固定指令');

  const beats = Array.isArray(item.beats) ? item.beats : [];
  if (beats.length !== BASELINE.beats) {
    problems.push(`节拍数应为 ${BASELINE.beats}，实际 ${beats.length}`);
  }
  beats.forEach((beat, index) => {
    const label = `第 ${index + 1} 拍`;
    need(beat && beat.id, `${label} 拍号`);
    need(beat && beat.label, `${label} 标题`);
    need(beat && beat.event, `${label} 必发事件`);
    need(beat && beat.goal, `${label} 目标`);
    need(beat && beat.obstacle, `${label} 阻碍`);
    need(beat && beat.cost, `${label} 代价`);
    need(beat && beat.infoGain, `${label} 信息增量`);
  });
  if (beats.length && !beats[beats.length - 1].hook) {
    problems.push('最后一拍缺章末钩子');
  }

  const characters = Array.isArray(item.characters) ? item.characters : [];
  if (characters.length < 2) problems.push('人物卡少于 2 张，判不出动机与关系');
  const personNames = new Set((item.properNouns && item.properNouns.person) || []);
  characters.forEach((character) => {
    if (!character || !character.name) {
      problems.push('有人物卡没写名字');
      return;
    }
    need(character.goal, `人物卡「${character.name}」的动机`);
    if (!personNames.has(character.name)) {
      problems.push(`人物卡「${character.name}」不在专名清单里，专名密度会漏计`);
    }
  });

  const anchors = Array.isArray(item.anchors) ? item.anchors : [];
  if (!anchors.length) problems.push('缺史实锚点，人工项 B3 无从比对');
  const blankAreas = Array.isArray(item.blankAreas) ? item.blankAreas : [];
  if (!blankAreas.length) problems.push('缺可虚构空白区，作者会不知道哪里可以放开写');

  const properNouns = item.properNouns || {};
  for (const category of ['person', 'place', 'office', 'era']) {
    if (!Array.isArray(properNouns[category]) || !properNouns[category].length) {
      problems.push(`专名清单缺 ${category} 类`);
    }
  }

  return { ok: problems.length === 0, problems };
}

module.exports = {
  CASES,
  BASELINE_SAMPLES,
  listCases,
  listBaselineSamples,
  getCase,
  getBaselineSample,
  toWriterBrief,
  validateCase,
};
