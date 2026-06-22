import React from 'react';
import { Text, StyleSheet } from 'react-native';
import { Portal } from 'react-native-paper';

import { RadioButton } from '@components/RadioButton/RadioButton';
import { ThemeColors } from '@theme/types';
import { getString } from '@strings/translations';
import { useAppSettings } from '@hooks/persisted';
import { Modal } from '@components';

interface Props {
  downloadDelay: number;
  modalVisible: boolean;
  hideModal: () => void;
  theme: ThemeColors;
}

const DownloadDelayModal: React.FC<Props> = ({
  theme,
  downloadDelay,
  hideModal,
  modalVisible,
}) => {
  const { setAppSettings } = useAppSettings();
  return (
    <Portal>
      <Modal visible={modalVisible} onDismiss={hideModal}>
        <Text style={[styles.modalHeader, { color: theme.onSurface }]}>
          {getString('advancedSettingsScreen.downloadDelay')}
        </Text>
        {[0, 100, 250, 500, 1000, 2000].map(delay => (
          <RadioButton
            key={delay}
            status={downloadDelay === delay}
            onPress={() => setAppSettings({ downloadDelay: delay })}
            label={delay.toString()}
            theme={theme}
          />
        ))}
      </Modal>
    </Portal>
  );
};

export default DownloadDelayModal;

const styles = StyleSheet.create({
  modalHeader: {
    fontSize: 24,
    marginBottom: 10,
    paddingHorizontal: 24,
  },
});
