import React from 'react';

export type IconBaseProps = Omit<React.SVGProps<SVGSVGElement>, 'name'> & {
    size?: string | number;
    title?: string;
};

export type IconType = React.FC<IconBaseProps>;

interface IconDefinition {
    viewBox: string;
    attributes?: Record<string, string | number>;
}

const ANT_VIEW_BOX = '0 0 1024 1024';
const STANDARD_VIEW_BOX = '0 0 24 24';
const BOOTSTRAP_VIEW_BOX = '0 0 16 16';

const ANT_ICON = { viewBox: ANT_VIEW_BOX } satisfies IconDefinition;
const STANDARD_ICON = { viewBox: STANDARD_VIEW_BOX } satisfies IconDefinition;
const BOOTSTRAP_ICON = {
    viewBox: BOOTSTRAP_VIEW_BOX,
    attributes: { fill: 'currentColor' }
} satisfies IconDefinition;
const FEATHER_ICON = {
    viewBox: STANDARD_VIEW_BOX,
    attributes: {
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round'
    }
} satisfies IconDefinition;

const ICON_DEFINITIONS = {
    AiFillEye: ANT_ICON,
    AiFillEyeInvisible: ANT_ICON,
    AiOutlineCheck: ANT_ICON,
    AiOutlineClear: {
        viewBox: ANT_VIEW_BOX,
        attributes: { t: '1569683368540', version: '1.1' }
    },
    AiOutlineEdit: ANT_ICON,
    AiOutlineInfoCircle: ANT_ICON,
    AiOutlinePlus: ANT_ICON,
    AiOutlineQrcode: ANT_ICON,
    AiOutlineSave: ANT_ICON,
    AiOutlineSearch: ANT_ICON,
    AiOutlineWarning: ANT_ICON,
    BiCopy: STANDARD_ICON,
    BiErrorAlt: STANDARD_ICON,
    BiRefresh: STANDARD_ICON,
    BiTrash: STANDARD_ICON,
    BsBootstrapReboot: BOOTSTRAP_ICON,
    BsCheckAll: BOOTSTRAP_ICON,
    BsChevronDown: BOOTSTRAP_ICON,
    BsGear: BOOTSTRAP_ICON,
    BsTerminal: BOOTSTRAP_ICON,
    BsTrash: BOOTSTRAP_ICON,
    BsUnlockFill: BOOTSTRAP_ICON,
    FaGoogle: { viewBox: '0 0 488 512' },
    FiCopy: FEATHER_ICON,
    FiEdit2: FEATHER_ICON,
    FiExternalLink: FEATHER_ICON,
    FiSend: FEATHER_ICON,
    FiTrash: FEATHER_ICON,
    GoFileSubmodule: STANDARD_ICON,
    IoIosTimer: { viewBox: '0 0 512 512' },
    IoIosWarning: { viewBox: '0 0 512 512' },
    MdDesktopAccessDisabled: STANDARD_ICON,
    MdErrorOutline: STANDARD_ICON,
    RiDragDropLine: STANDARD_ICON,
    VscDebugRestart: BOOTSTRAP_ICON,
    VscDebugStart: BOOTSTRAP_ICON
} as const satisfies Record<string, IconDefinition>;

export type UiIconName = keyof typeof ICON_DEFINITIONS;
export type UiIconProps = IconBaseProps & { name: UiIconName };

export const UiIcon = ({
    name,
    size = '1em',
    title,
    children,
    ref,
    width = size,
    height = size,
    viewBox,
    'aria-hidden': ariaHidden = true,
    focusable = false,
    ...svgProps
}: UiIconProps): React.JSX.Element => {
    const definition: IconDefinition = ICON_DEFINITIONS[name];

    return (
        <svg
            ref={ref}
            stroke="currentColor"
            fill="currentColor"
            strokeWidth={0}
            {...definition.attributes}
            {...svgProps}
            viewBox={viewBox ?? definition.viewBox}
            width={width}
            height={height}
            aria-hidden={ariaHidden}
            focusable={focusable}
            xmlns="http://www.w3.org/2000/svg"
        >
            {title && <title>{title}</title>}
            <use href={`#ui-icon-${name}`} />
            {children}
        </svg>
    );
};

const createIcon = (name: UiIconName): IconType => {
    const Icon: IconType = props => <UiIcon {...props} name={name} />;
    Icon.displayName = name;
    return Icon;
};

export const AiFillEye = createIcon('AiFillEye');
export const AiFillEyeInvisible = createIcon('AiFillEyeInvisible');
export const AiOutlineCheck = createIcon('AiOutlineCheck');
export const AiOutlineClear = createIcon('AiOutlineClear');
export const AiOutlineEdit = createIcon('AiOutlineEdit');
export const AiOutlineInfoCircle = createIcon('AiOutlineInfoCircle');
export const AiOutlinePlus = createIcon('AiOutlinePlus');
export const AiOutlineQrcode = createIcon('AiOutlineQrcode');
export const AiOutlineSave = createIcon('AiOutlineSave');
export const AiOutlineSearch = createIcon('AiOutlineSearch');
export const AiOutlineWarning = createIcon('AiOutlineWarning');
export const BiCopy = createIcon('BiCopy');
export const BiErrorAlt = createIcon('BiErrorAlt');
export const BiRefresh = createIcon('BiRefresh');
export const BiTrash = createIcon('BiTrash');
export const BsBootstrapReboot = createIcon('BsBootstrapReboot');
export const BsCheckAll = createIcon('BsCheckAll');
export const BsChevronDown = createIcon('BsChevronDown');
export const BsGear = createIcon('BsGear');
export const BsTerminal = createIcon('BsTerminal');
export const BsTrash = createIcon('BsTrash');
export const BsUnlockFill = createIcon('BsUnlockFill');
export const FaGoogle = createIcon('FaGoogle');
export const FiCopy = createIcon('FiCopy');
export const FiEdit2 = createIcon('FiEdit2');
export const FiExternalLink = createIcon('FiExternalLink');
export const FiSend = createIcon('FiSend');
export const FiTrash = createIcon('FiTrash');
export const GoFileSubmodule = createIcon('GoFileSubmodule');
export const IoIosTimer = createIcon('IoIosTimer');
export const IoIosWarning = createIcon('IoIosWarning');
export const MdDesktopAccessDisabled = createIcon('MdDesktopAccessDisabled');
export const MdErrorOutline = createIcon('MdErrorOutline');
export const RiDragDropLine = createIcon('RiDragDropLine');
export const VscDebugRestart = createIcon('VscDebugRestart');
export const VscDebugStart = createIcon('VscDebugStart');
