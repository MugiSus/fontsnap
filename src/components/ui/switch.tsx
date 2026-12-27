import type { JSX, ValidComponent } from 'solid-js';
import { splitProps } from 'solid-js';
import type { PolymorphicProps } from '@kobalte/core/polymorphic';
import * as SwitchPrimitive from '@kobalte/core/switch';

export const Switch = SwitchPrimitive.Root;
export const SwitchDescription = SwitchPrimitive.Description;
export const SwitchErrorMessage = SwitchPrimitive.ErrorMessage;

type SwitchControlProps = SwitchPrimitive.SwitchControlProps & {
  class?: string;
  children?: JSX.Element;
};

export function SwitchControl<T extends ValidComponent = 'input'>(
  props: PolymorphicProps<T, SwitchControlProps>,
) {
  const [local, others] = splitProps(props as SwitchControlProps, [
    'class',
    'children',
  ]);
  return (
    <>
      <SwitchPrimitive.Input class='peer sr-only' />
      <SwitchPrimitive.Control
        class={`inline-flex h-[14px] w-[24px] shrink-0 cursor-pointer items-center border-2 border-transparent bg-[#d4d4d4] transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-black data-[checked]:bg-black data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 ${local.class ?? ''}`}
        {...others}
      >
        {local.children}
      </SwitchPrimitive.Control>
    </>
  );
}

type SwitchThumbProps = SwitchPrimitive.SwitchThumbProps & {
  class?: string;
};

export function SwitchThumb<T extends ValidComponent = 'div'>(
  props: PolymorphicProps<T, SwitchThumbProps>,
) {
  const [local, others] = splitProps(props as SwitchThumbProps, ['class']);
  return (
    <SwitchPrimitive.Thumb
      class={`pointer-events-none block size-[10px] translate-x-0 bg-white transition-transform duration-150 data-[checked]:translate-x-[10px] ${local.class ?? ''}`}
      {...others}
    />
  );
}

type SwitchLabelProps = SwitchPrimitive.SwitchLabelProps & {
  class?: string;
};

export function SwitchLabel<T extends ValidComponent = 'label'>(
  props: PolymorphicProps<T, SwitchLabelProps>,
) {
  const [local, others] = splitProps(props as SwitchLabelProps, ['class']);
  return (
    <SwitchPrimitive.Label
      class={`cursor-pointer font-inter text-xs font-medium text-black select-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 ${local.class ?? ''}`}
      {...others}
    />
  );
}
