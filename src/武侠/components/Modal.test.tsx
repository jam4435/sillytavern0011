import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActivePanel } from '../types';
import Modal from './Modal';

describe('Modal keyboard & accessibility', () => {
  it('按 Escape 只关闭最顶层弹窗，且提供 dialog 语义', () => {
    const closeOuter = vi.fn();
    const closeInner = vi.fn();
    render(
      <>
        <Modal isOpen onClose={closeOuter} title="角色" type={ActivePanel.CHARACTER}>
          <div>外层内容</div>
        </Modal>
        <Modal isOpen onClose={closeInner} title="头像预览" type={ActivePanel.CHARACTER}>
          <div>内层内容</div>
        </Modal>
      </>,
    );

    const dialogs = screen.getAllByRole('dialog');
    expect(dialogs).toHaveLength(2);
    expect(dialogs[0]).toHaveAttribute('aria-modal', 'true');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(closeInner).toHaveBeenCalledTimes(1);
    expect(closeOuter).not.toHaveBeenCalled();
  });

  it('showCloseButton 为 false 时不响应 Escape 关闭', () => {
    const onClose = vi.fn();
    render(
      <Modal isOpen onClose={onClose} title="强制弹窗" type={ActivePanel.SETTINGS} showCloseButton={false}>
        <div>锁定</div>
      </Modal>,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});
