import React, { useEffect, useMemo, useState } from 'react';
import { Input, Modal, Form, message, Empty, Divider } from 'antd';
import { PlusOutlined, EditOutlined, DeleteOutlined, AimOutlined } from '@ant-design/icons';
import api from '../../api/client';
import { useWorkspace } from '../../store/workspace';
import useCardOccurrences from './useCardOccurrences';
import { CardHitBadge, CardHitList } from './CardOccurrences';
import PendingProposals from '../Assistant/PendingProposals';

/** 别名串按作者常用的中英文标点拆开，与服务端匹配规则保持一致。 */
function splitAliases(raw) {
  return String(raw || '')
    .split(/[,，、;；|/\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 三组变量的小标题：比字段弱一档，只做分组，不抢注意力。 */
const groupHeadingStyle = { margin: '14px 0 8px', fontSize: 12, color: 'var(--text-tertiary)' };

/**
 * 人物卡面板。
 *
 * 人物卡是 AI 知道"这个人是谁"的唯一来源，因此字段要跟写作决策对齐：
 * 说话风格（对白辨识度）、核心目标（行为动机）、成长弧（转变铺垫）。
 *
 * 每张卡还显示本名和别名在正文里出现的章节：这是「这个角色到底写了多少」
 * 最直接的度量，也是改名时判断影响面的依据。
 */
export default function CharacterPanel({ workId, proposals = [] }) {
  const { chapter, loadChapter, dispatch } = useWorkspace();
  const [characters, setCharacters] = useState([]);
  const [editing, setEditing] = useState(null);
  const [form] = Form.useForm();

  // 本名 + 别名一起检索：正文里叫「老陈」和叫「陈默」都是在写这个人
  const cards = useMemo(
    () =>
      characters.map((c) => ({
        id: c.id,
        label: c.name,
        words: [c.name, ...splitAliases(c.aliases)],
      })),
    [characters]
  );
  const { stats, selectedId, toggle, goto } = useCardOccurrences(workId, cards);

  const load = async () => {
    if (!workId) return;
    try {
      const res = await api.get(`/characters?workId=${workId}`);
      setCharacters(res.data);
    } catch (e) {
      message.error('人物卡加载失败');
    }
  };

  useEffect(() => {
    load();
    // 从左栏或右侧确认提案后，服务端已经建卡；这里重拉一次，
    // 否则新卡要等切面板才出现。
    const onCards = () => load();
    window.addEventListener('ct:cards-changed', onCards);
    return () => window.removeEventListener('ct:cards-changed', onCards);
  }, [workId]);

  const openEditor = (character) => {
    setEditing(character || {});
    form.setFieldsValue(
      character || {
        name: '',
        aliases: '',
        role: '',
        identity: '',
        personality: '',
        speech: '',
        goal: '',
        arc: '',
        canon: '',
        stance: '',
        bottom_line: '',
        weakness: '',
        physio_age: '',
        physio_looks: '',
        physio_habit: '',
        social_origin: '',
        social_job: '',
        social_class: '',
        social_relations: '',
        psych_want: '',
        psych_fear: '',
        psych_belief: '',
        notes: '',
      }
    );
  };

  /**
   * 改名后问一句要不要连正文一起改。
   *
   * 只替换旧本名：别名怎么改是另一件事，自动把「老陈」也换掉
   * 很可能把对白的语气改没了。
   */
  const offerRenameInText = async (from, to, before) => {
    // 出现统计是异步扫的：刚打开面板就改名时 stats 可能还是空的，
    // 直接 return 会让「全文一起改」悄悄不出现，作者以为功能没做。
    // 这里现扫一次旧名，确认正文里到底有没有。
    let known = before;
    if (!known?.total) {
      try {
        const res = await api.post('/occurrences/scan', {
          workId,
          items: [{ key: 'rename', words: [from] }],
        });
        const hit = res.data?.rename;
        if (hit?.total) known = hit;
      } catch (e) {
        // 扫描失败就当没出现：不能因为一个统计把改名本身卡住
      }
    }
    if (!known?.total) return;
    const hits = known;
    Modal.confirm({
      title: '正文里的旧名要一起改吗？',
      content: (
        <div>
          <p style={{ marginBottom: 6 }}>
            正文里有 <b>{hits.total}</b> 处「{from}」，分布在 {hits.chapters.length} 章。
          </p>
          <p style={{ color: 'var(--text-tertiary)', fontSize: 12 }}>
            一并替换会直接改写正文，每章都会留一份自动版本，可在版本历史里回滚。
          </p>
        </div>
      ),
      okText: `全部替换（${hits.total} 处）`,
      cancelText: '只改卡片',
      onOk: async () => {
        try {
          const res = await api.post('/occurrences/replace', {
            workId,
            words: [from],
            replacement: to,
          });
          message.success(`已替换 ${res.data.replaced} 处`);
          // 改动明细留在 AI 侧栏：弹窗一关、章节一切，只看 toast 就找不回来了。
          dispatch({
            type: 'message/add',
            message: {
              id: `chg-${Date.now()}`,
              role: 'system',
              content: `已把正文里的「${from}」改成「${to}」，共 ${res.data.replaced} 处`,
              items: res.data.chapters || [],
            },
          });
          // 接口返回的字段名是 chapterId，不是 id——写成 c.id 永远匹配不上，
          // 表现就是「替换成功了，但屏幕上的字没变」。
          if (res.data.chapters?.some((c) => c.chapterId === chapter?.id)) {
            await loadChapter(chapter.id);
          }
          await load();
        } catch (e) {
          message.error(e.response?.data?.error || '替换失败');
        }
      },
    });
  };

  const save = async () => {
    const values = await form.validateFields();
    const oldName = editing?.id ? editing.name : '';
    const newName = String(values.name || '').trim();
    // 改名前的出现统计要现在就取：保存后重扫的是新名字
    const before = editing?.id ? stats[editing.id] : null;
    try {
      if (editing?.id) {
        await api.put(`/characters/${editing.id}`, values);
      } else {
        await api.post('/characters', { ...values, workId });
      }
      setEditing(null);
      message.success('已保存');
      await load();
      if (oldName && newName && newName !== oldName) {
        await offerRenameInText(oldName, newName, before);
      }
    } catch (e) {
      message.error(e.response?.data?.error || '保存失败');
    }
  };

  const remove = (character) => {
    Modal.confirm({
      title: `删除人物「${character.name}」？`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await api.delete(`/characters/${character.id}`);
        load();
      },
    });
  };

  if (!workId) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="先选一个作品" />;
  }

  return (
    <div className="ct-panel">
      <PendingProposals
        proposals={proposals}
        heading="待确认人物"
        showKind={false}
        variant="panel"
      />

      <button type="button" className="ct-add-btn" onClick={() => openEditor(null)}>
        <PlusOutlined />
        新建人物卡
      </button>

      {characters.map((c) => {
        const active = selectedId === c.id;
        return (
          <div key={c.id} className={`ct-card-item${active ? ' is-selected' : ''}`}>
            <div className="ct-item">
              <button
                type="button"
                className="ct-item-main"
                onClick={() => openEditor(c)}
                title={`编辑「${c.name}」`}
              >
                <span className="ct-item-title">{c.name}</span>
                {c.role && <span className="ct-item-meta">{c.role}</span>}
                <CardHitBadge stat={stats[c.id]} />
              </button>
              <div className="ct-item-actions">
                <button
                  type="button"
                  className={`ct-item-act${active ? ' is-on' : ''}`}
                  title={active ? '取消正文标黄' : '在正文中标出这个人物'}
                  aria-label={`定位 ${c.name}`}
                  onClick={() => toggle(cards.find((x) => x.id === c.id))}
                >
                  <AimOutlined />
                </button>
                <button
                  type="button"
                  className="ct-item-act"
                  title="编辑"
                  aria-label={`编辑 ${c.name}`}
                  onClick={() => openEditor(c)}
                >
                  <EditOutlined />
                </button>
                <button
                  type="button"
                  className="ct-item-act is-danger"
                  title="删除"
                  aria-label={`删除 ${c.name}`}
                  onClick={() => remove(c)}
                >
                  <DeleteOutlined />
                </button>
              </div>
            </div>

            {active && (
              <CardHitList stat={stats[c.id]} onGoto={goto} />
            )}
          </div>
        );
      })}

      {characters.length === 0 && (
        <p className="ct-hint">还没有人物卡。</p>
      )}

      <Modal
        open={!!editing}
        title={editing?.id ? '编辑人物' : '新建人物'}
        okText="保存"
        cancelText="取消"
        width={520}
        // 三组变量加进来后字段变长，弹窗正文限高滚动，保存按钮始终可见。
        styles={{ body: { maxHeight: '62vh', overflowY: 'auto', paddingRight: 4 } }}
        onOk={save}
        onCancel={() => setEditing(null)}
      >
        <Form form={form} layout="vertical" size="small" requiredMark={false}>
          <Form.Item name="name" label="姓名" rules={[{ required: true, message: '请输入姓名' }]}>
            <Input placeholder="陈默" />
          </Form.Item>
          <Form.Item name="aliases" label="别名 / 称呼" help="用逗号分隔。正文里出现任一称呼，AI 都会带上这张卡。">
            <Input placeholder="老陈，小默" />
          </Form.Item>
          <Form.Item name="role" label="身份">
            <Input placeholder="刑侦支队队长" />
          </Form.Item>
          <Form.Item name="identity" label="背景">
            <Input.TextArea rows={2} placeholder="出身、经历、关键事件" />
          </Form.Item>
          <Form.Item name="personality" label="性格">
            <Input.TextArea rows={2} placeholder="沉稳、多疑、护短" />
          </Form.Item>
          <Form.Item name="speech" label="说话风格" help="这是对白辨识度的关键。">
            <Input.TextArea rows={2} placeholder="话少，句子短，不用形容词" />
          </Form.Item>

          {/* 三组变量：OOC 只看行为能不能由它们解释，所以这里按组收口。 */}
          <p className="ct-hint" style={{ marginBottom: 0 }}>
            三组变量决定人物行为是否「正当」。AI 生成与 OOC 检查都以它们为依据，留空的项不参与判断。
          </p>
          <Divider orientation="left" plain style={groupHeadingStyle}>
            生理
          </Divider>
          <Form.Item name="physio_age" label="年龄">
            <Input placeholder="34 岁" />
          </Form.Item>
          <Form.Item name="physio_looks" label="外貌">
            <Input.TextArea rows={2} placeholder="瘦高，左手有旧疤，常年穿深色外套" />
          </Form.Item>
          <Form.Item name="physio_habit" label="习惯动作" help="紧张、说谎、思考时身上会先出现什么。">
            <Input placeholder="说话前先摸左耳；进门一定先看出口" />
          </Form.Item>

          <Divider orientation="left" plain style={groupHeadingStyle}>
            社会
          </Divider>
          <Form.Item name="social_origin" label="出身">
            <Input placeholder="城郊铁匠家，长子" />
          </Form.Item>
          <Form.Item name="social_job" label="职业">
            <Input placeholder="刑侦支队队长" />
          </Form.Item>
          <Form.Item name="social_class" label="阶层">
            <Input placeholder="体制内中层，靠工资与旧案人情办事" />
          </Form.Item>
          <Form.Item name="social_relations" label="关系" help="跟谁绑在一起、欠谁、怕谁知道什么。">
            <Input.TextArea rows={2} placeholder="与法医老周是过命交情；欠局长一次人情" />
          </Form.Item>

          <Divider orientation="left" plain style={groupHeadingStyle}>
            心理
          </Divider>
          <Form.Item name="psych_want" label="最想要">
            <Input placeholder="查清三年前那桩旧案" />
          </Form.Item>
          <Form.Item name="psych_fear" label="最怕">
            <Input placeholder="再一次因为自己的判断害死同伴" />
          </Form.Item>
          <Form.Item name="psych_belief" label="坚信什么" help="他认为世界是怎么运转的，越线也不会放弃的那条。">
            <Input.TextArea rows={2} placeholder="证据不会骗人，人会" />
          </Form.Item>

          <Form.Item name="goal" label="核心目标" help="他当下最想达成什么，AI 靠它推演行为。">
            <Input placeholder="查清三年前那桩旧案" />
          </Form.Item>
          <Form.Item name="arc" label="成长弧" help="从什么状态变成什么状态。">
            <Input placeholder="从独来独往到愿意信任搭档" />
          </Form.Item>
          {/* 历史悬疑模板的四项。留空不写入任何标签，老卡片行为不变。 */}
          <Form.Item name="canon" label="正史 / 虚构" help="这个人哪些是史实、哪些是虚构。">
            <Input placeholder="史实人物；早年经历为虚构" />
          </Form.Item>
          <Form.Item name="stance" label="立场" help="他站在谁那边，遇到冲突会怎么选。">
            <Input placeholder="忠于司空，但不愿牵连旧友" />
          </Form.Item>
          <Form.Item name="bottom_line" label="底线" help="什么事他绝不会做，越线即人设崩坏。">
            <Input placeholder="不出卖同僚，不杀妇孺" />
          </Form.Item>
          <Form.Item name="weakness" label="弱点" help="能被对手利用的软肋。">
            <Input placeholder="多疑；护短，容易被家人要挟" />
          </Form.Item>
          <Form.Item name="notes" label="备注">
            <Input.TextArea rows={2} placeholder="禁忌、习惯、小动作" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
