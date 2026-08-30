import { Box, TextInput, Button, Group } from '@mantine/core';
import type { BoxProps, ButtonProps, TextInputProps } from '@mantine/core';
import React from 'react';

interface FilePickerProps {
    onFileChange: (fileList: Array<File>) => void;
    onClear: () => void;
    placeholder: string;
    clearButtonLabel?: string;
    hideClearButton?: boolean;
    multipleFiles?: boolean;
    accept?: string;
    inputProps?: TextInputProps;
    inputGroupProps?: BoxProps;
    buttonProps?: ButtonProps;
    disabled?: boolean;
    /** Ref to the visible read-only text field (the hidden native file input has its own ref). */
    visibleInputRef?: React.Ref<HTMLInputElement>;
}

interface FilePickerState {
    files: File[];
}

class FilePicker extends React.Component<FilePickerProps, FilePickerState> {
    static defaultProps = {
        clearButtonLabel: 'Clear',
        multipleFiles: false,
        accept: undefined,
        hideClearButton: false,
        inputProps: undefined,
        inputGroupProps: undefined,
        buttonProps: undefined,
        disabled: false,
        visibleInputRef: undefined
    };

    private inputRef = React.createRef<HTMLInputElement>();

    constructor(props: FilePickerProps) {
        super(props);

        this.state = {
            files: [],
        };
    }

    public reset = (): void => {
        this.setState({ files: [] });
        this.clearInnerInput();
        this.props.onClear();
    };

    private handleOnFileChange = (ev: React.ChangeEvent<HTMLInputElement>) => {
        if (this.props.disabled) {
            this.clearInnerInput();
            return;
        }
        const files = [];
        for (const f of ev.target?.files ?? []) {
            files.push(f);
        }

        this.setState({ files });
        this.clearInnerInput();
        if (this.props.onFileChange) {
            this.props.onFileChange(files);
        }
    };

    private handleOnClearClick = () => {
        if (this.props.disabled) return;
        this.reset();
    };

    private clearInnerInput() {
        if (this.inputRef?.current) {
            this.inputRef.current.value = '';
        }
    }

    private handleOnInputClick = () => {
        if (this.props.disabled) return;
        if (this.inputRef?.current) {
            this.inputRef.current.value = '';

            this.inputRef.current.click();
        }
    };

    render = (): React.JSX.Element => {
        const {
            placeholder,
            clearButtonLabel,
            hideClearButton,
            multipleFiles,
            accept,
            inputProps,
            inputGroupProps,
            buttonProps,
            disabled,
            visibleInputRef
        } = this.props;

        return (
            <Box {...inputGroupProps}>
                <input
                    type="file"
                    ref={this.inputRef}
                    accept={accept}
                    style={{ display: 'none' }}
                    multiple={multipleFiles}
                    disabled={disabled}
                    onChange={this.handleOnFileChange}
                    data-testid={placeholder}
                />

                <TextInput
                    ref={visibleInputRef}
                    placeholder={placeholder}
                    {...{
                        ...inputProps,
                        label: inputProps?.label ?? placeholder,
                        readOnly: true,
                        disabled: disabled || inputProps?.disabled,
                        value: this.state.files.map(f => f.name).join(', ')
                    }}
                />

                <Group mt='xs' gap='xs'>
                    <Button type='button' variant='default' disabled={disabled} onClick={this.handleOnInputClick}>
                        Choose file
                    </Button>
                    {!hideClearButton && (
                        <ClearButton
                            clearButtonLabel={clearButtonLabel ?? 'Clear'}
                            onButtonClick={this.handleOnClearClick}
                            buttonProps={buttonProps}
                            disabled={disabled}
                        />
                    )}
                </Group>
            </Box>
        );
    };
}

type ClearButtonProps = Pick<FilePickerProps, 'clearButtonLabel' | 'buttonProps'> & {
    onButtonClick: () => void;
    disabled?: boolean;
};

const ClearButton: React.FC<ClearButtonProps> = ({
    clearButtonLabel,
    onButtonClick,
    buttonProps,
    disabled
}) => (
    <Box bg={'transparent'} style={{ borderColor: 'transparent' }}>
        <Button
            {...buttonProps}
            type='button'
            disabled={disabled || buttonProps?.disabled}
            onClick={onButtonClick}
        >
            {clearButtonLabel ?? 'Clear'}
        </Button>
    </Box>
);

export default FilePicker;
