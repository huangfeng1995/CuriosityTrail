import React, { useState } from 'react';
import { Button } from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import ExportDialog from './ExportDialog';

/**
 * 导出按钮。
 *
 * 先开「导出前检查」：范围、每章质量档、格式都能在弹窗里看清，
 * 默认只导可交付的章节。真正下载仍走现有 /api/export 接口。
 */
export default function ExportButton({
  scope,
  id,
  workId,
  size = 'small',
  label = '导出',
  block,
}) {
  const [open, setOpen] = useState(false);
  const targetWork = workId || (scope === 'work' ? id : '');

  return (
    <>
      <Button
        size={size}
        block={block}
        icon={<DownloadOutlined />}
        disabled={!targetWork}
        onClick={() => setOpen(true)}
      >
        {label}
      </Button>
      <ExportDialog
        open={open}
        workId={targetWork}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
